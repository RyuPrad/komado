import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { paths, DEFAULT_CONFIG, ensureDirs } from '../config.js';
import { acquireProgressLock } from './progressLock.js';
import { normalizeConfig, normalizeCredentials } from './preferences.js';
import { logger } from '../lib/logger.js';

// While the app is uninstalling itself, every writer no-ops so a pending debounced
// save (or the flushProgress() that quit() runs) can't recreate the data directory
// we just deleted. Set once, never unset - the process is on its way out.
let persistenceDisabled = false;
export function disablePersistence() {
  persistenceDisabled = true;
  clearTimeout(saveTimer);
}
export const isPersistenceDisabled = () => persistenceDisabled;

// Write-to-temp + rename so a crash mid-write never corrupts the file.
function writeJsonAtomic(file, data) {
  if (persistenceDisabled) return;
  ensureDirs();
  const prior = fs.lstatSync(file, { throwIfNoEntry: false });
  if (prior) {
    if (!prior.isFile() || prior.nlink !== 1) throw Error('Cannot replace a linked or non-regular data file.');
    // A writable parent would otherwise let rename replace a read-only file.
    fs.accessSync(file, fs.constants.W_OK);
    if (process.platform !== 'win32' && !(prior.mode & 0o222)) {
      throw Object.assign(Error('File is read-only.'), { code: 'EACCES' });
    }
  }
  const tmp = file + '.' + randomUUID() + '.tmp';
  const mode = file === paths.credentialsFile ? 0o600 : (prior?.mode ?? 0o600) & 0o777;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { flag: 'wx', mode });
    fs.renameSync(tmp, file);
  } catch (err) {
    if (err.code !== 'EEXIST') {
      try { fs.unlinkSync(tmp); } catch { /* partial file may not exist */ }
    }
    throw err;
  }
}

// ---- Config (user prefs + library paths) -------------------------------
let config = null;
let configUnavailable = false;
let configStamp = null; // undefined means the last refresh found no file.
function fileStamp(file) {
  const st = fs.statSync(file, { throwIfNoEntry: false, bigint: true });
  return st && [st.ino, st.mtimeNs, st.ctimeNs, st.size].join(':');
}
// A separate reader can change preferences during a long-lived session.
// Only reparse the file and notify React when its identity changes.
export function refreshConfig() {
  if (persistenceDisabled) return getConfig();
  try {
    const stamp = fileStamp(paths.configFile);
    if (config && !configUnavailable && stamp === configStamp) return config;
    const saved = stamp ? JSON.parse(fs.readFileSync(paths.configFile, 'utf8')) : {};
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw Error('Invalid settings');
    configStamp = stamp;
    configUnavailable = false;
    config = normalizeConfig(saved);
  } catch (err) {
    if (configUnavailable) return config;
    configUnavailable = true;
    logger.warn('Could not refresh preferences', err);
    // A missing file is a new installation. Unreadable settings may hide
    // explicit opt-outs. Keep the last usable layout but suspend sharing.
    config = normalizeConfig({
      ...config, syncProgress: false, desktopNotifications: false, agentBadge: false,
      companionAgents: [], notifyInput: false, notifyDone: false,
    });
  }
  notifyConfig();
  return config;
}
export function getConfig({ fresh = false } = {}) {
  if (persistenceDisabled) return config ?? DEFAULT_CONFIG;
  return !config || fresh ? refreshConfig() : config;
}
const configListeners = new Set();
export function subscribeConfig(listener) {
  configListeners.add(listener);
  return () => configListeners.delete(listener);
}
function notifyConfig() {
  // A failed subscriber must not cause setup to roll back an already
  // committed change, or prevent the other readers from refreshing.
  for (const listener of configListeners) {
    try { listener(); } catch (err) { logger.warn('Could not refresh settings view', err); }
  }
}

function readSavedConfig() {
  try {
    const saved = JSON.parse(fs.readFileSync(paths.configFile, 'utf8'));
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) return saved;
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    if (!(err instanceof SyntaxError)) throw err;
  }
  throw Error('Invalid settings. Check config.json and try again.');
}

// A second reader can change the same list between refresh and save. Apply
// edits synchronously to the latest view while holding the per-file lock.
// A null patch skips the write. Companion also rolls back under this lock.
export function setConfig(edit, { rollback } = {}) {
  if (persistenceDisabled) return getConfig();
  ensureDirs();
  const release = acquireProgressLock(paths.configFile, true);
  if (!release) throw Error('Settings are busy in another window. Try again.');
  let next;
  try {
    const saved = readSavedConfig();
    const patch = typeof edit === 'function' ? edit(normalizeConfig(saved)) : edit;
    if (patch === null) return getConfig();
    const data = { ...DEFAULT_CONFIG, ...saved, ...patch };
    next = normalizeConfig(data);
    writeJsonAtomic(paths.configFile, data);
  } catch (err) {
    rollback?.(err);
    throw err;
  } finally {
    try { release(); } catch (err) { logger.warn('Could not release settings lock', err); }
  }
  config = next;
  configUnavailable = false;
  configStamp = null; // Force a fresh comparison on the next external check.
  notifyConfig();
  return config;
}

// ---- Reading progress --------------------------------------------------
// Shape: { [mangaKey]: { source, mangaId, mangaTitle, chapterId,
//   chapterNumber, chapterVolume, page, updatedAt } }
// A regular window and Companion share one file. Only the titles actually
// touched here may be written back. A reader that only browsed has no work.
let progress = {};
let progressStamp;
let onDisk = {};
let historyProblem = '';
export const getHistoryProblem = () => historyProblem;

// Opening a page supersedes what was already saved at that moment, even
// after a reboot or clock correction. Only *competing* opens require a
// comparison. Those processes overlap on the same machine, so use their
// monotonic clocks instead of the civil time displayed in Continue.
function shouldWrite(saved, { entry, previous }) {
  if (!saved || (saved.openedAtNs === previous?.openedAtNs && saved.updatedAt === previous?.updatedAt)) return true;
  if (typeof saved.openedAtNs === 'string' && /^\d{1,24}$/.test(saved.openedAtNs)) {
    return BigInt(entry.openedAtNs) > BigInt(saved.openedAtNs);
  }
  return !Number.isFinite(saved.updatedAt) || entry.updatedAt > saved.updatedAt;
}

function readable(entry) {
  if (!entry || typeof entry.mangaId !== 'string' || typeof entry.source !== 'string'
      || typeof entry.chapterId !== 'string') return null;
  const view = { ...entry };
  for (const key of ['mangaTitle', 'chapterNumber', 'chapterVolume', 'volume']) {
    if (typeof view[key] !== 'string' && !Number.isFinite(view[key])) view[key] = null;
  }
  if (!Number.isSafeInteger(view.page) || view.page < 0) view.page = 0;
  if (!Number.isFinite(view.updatedAt)) view.updatedAt = 0;
  return view;
}
const pending = new Map();
let saveTimer = null;
let exitFlushArmed = false;

function mergedProgress() {
  const stamp = fileStamp(paths.progressFile);
  const data = stamp ? JSON.parse(fs.readFileSync(paths.progressFile, 'utf8')) : {};
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('Invalid reading history');
  onDisk = { ...data };
  for (const [key, change] of pending) {
    if (shouldWrite(data[key], change)) data[key] = change.entry;
  }
  if (!pending.size) historyProblem = '';
  progressStamp = stamp;
  return data;
}

function loadProgress() {
  try {
    if (fileStamp(paths.progressFile) !== progressStamp) progress = mergedProgress();
  } catch (err) {
    historyProblem = 'Cannot read progress.json. Check the file before continuing.';
    logger.warn('Could not load reading history', err);
  }
  return progress;
}

function scheduleSave() {
  if (persistenceDisabled) return;
  if (!exitFlushArmed) {
    exitFlushArmed = true;
    process.once('exit', flushProgress);
  }
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => saveProgress(false), 400);
  saveTimer.unref?.();
}

export function getProgress(mangaKey) {
  return readable(loadProgress()[mangaKey]);
}
export function getAllProgress() {
  return Object.values(loadProgress()).map(readable).filter(Boolean)
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}
export function setProgress(mangaKey, entry) {
  if (persistenceDisabled) return;
  const current = loadProgress();
  const next = { ...entry, updatedAt: Date.now(), openedAtNs: process.hrtime.bigint().toString() };
  current[mangaKey] = next;
  pending.set(mangaKey, { entry: next, previous: onDisk[mangaKey] });
  scheduleSave();
}

function saveProgress(wait) {
  if (persistenceDisabled || !pending.size) return;
  try {
    ensureDirs();
    const release = acquireProgressLock(paths.progressFile, wait);
    if (!release) {
      if (wait) historyProblem = 'Reading history is busy. Some changes could not be saved.';
      scheduleSave();
      return;
    }
    try {
      const next = mergedProgress();
      writeJsonAtomic(paths.progressFile, next);
      progress = next;
      pending.clear();
      historyProblem = '';
      progressStamp = null;
    } finally {
      try { release(); } catch (err) { logger.warn('Could not release history lock', err); }
    }
  } catch (err) {
    // Never replace corrupt history with a partial session or crash in an
    // unref'd timer. Keep pending entries for the next save or exit flush.
    const reason = ['ENOSPC', 'EDQUOT'].includes(err.code) ? 'Free up disk space.'
      : ['EACCES', 'EPERM', 'EROFS'].includes(err.code) ? 'Check write permissions.'
        : 'Check progress.json and folder permissions.';
    historyProblem = 'Could not save reading history. ' + reason;
    logger.warn('Could not save reading history', err);
  }
}

export function flushProgress() {
  clearTimeout(saveTimer);
  saveProgress(true);
  return persistenceDisabled || pending.size === 0;
}

// ---- MangaDex credentials (OAuth2 personal client) ---------------------
// Only the durable secrets live here: the client id/secret and the rotating
// refresh token. The 15-min access token is kept in memory by auth.js and
// never written to disk. File is 0600 since it holds a long-lived secret.
// The object identity is a window-local snapshot. A replacement by another
// process invalidates it even if the two clients have the same client id.
let credentials = null;
let credentialsStamp;
export function getCredentials() {
  if (persistenceDisabled) return null;
  try {
    const stamp = fileStamp(paths.credentialsFile);
    if (stamp !== credentialsStamp) {
      credentials = stamp ? normalizeCredentials(JSON.parse(fs.readFileSync(paths.credentialsFile, 'utf8'))) : null;
      credentialsStamp = stamp;
    }
    return credentials;
  } catch (err) {
    logger.warn('Could not read credentials', err.code || err.name);
    credentialsStamp = undefined;
    credentials = null;
    return null;
  }
}

function updateCredentials(next, expected) {
  if (persistenceDisabled) return false;
  ensureDirs();
  const release = acquireProgressLock(paths.credentialsFile, true);
  if (!release) throw Error('Credentials are busy in another window. Try again.');
  try {
    if (expected !== undefined && expected !== getCredentials()) return false;
    if (next) writeJsonAtomic(paths.credentialsFile, next);
    else fs.rmSync(paths.credentialsFile, { force: true });
    credentialsStamp = fileStamp(paths.credentialsFile);
    credentials = next;
    return true;
  } finally {
    try { release(); } catch (err) { logger.warn('Could not release credentials lock', err); }
  }
}

export function setCredentials(next, expected) {
  const complete = normalizeCredentials(next);
  if (!complete) throw Error('Incomplete MangaDex credentials.');
  return updateCredentials(complete, expected) ? complete : null;
}
export function clearCredentials(expected) {
  return updateCredentials(null, expected);
}

// Refresh tokens rotate on use. Avoid sending the same one twice across
// processes. Keep the short commit lock free for login and logout throughout.
export function beginCredentialRefresh() {
  if (persistenceDisabled) return null;
  return acquireProgressLock(paths.credentialsFile + '.refresh', false);
}
