import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { paths, cacheDirectoryAvailable } from '../config.js';
import { getConfig, refreshConfig, isPersistenceDisabled } from '../state/store.js';
import { sendNotification } from './notify.js';

const labels = { codex: 'Codex', claude: 'Claude' };
const questions = new Set(['AskUserQuestion', 'request_user_input', 'request_user_input_async']);
const mailboxName = /^companion-[A-Za-z0-9]{6}$/;
const pulse = 'active';
// The entire event fits in a filename. No hook payload, raw session ID, or
// agent-supplied text is written, followed as a path, or displayed.
const eventName = /^((\d{13})-\d{20})-(codex|claude)-([a-f0-9]{16})-(working|permission|reminder|question|done|clear)-([a-f0-9]{16}|none)-([01])$/;
const ticketName = /^\.komado-notify-(\d{13})-\d{20}$/;
const ticketPath = stamp => path.join(paths.cacheDir, '.komado-notify-' + stamp);
const fingerprint = (value) => createHash('sha256').update(value).digest('hex').slice(0, 16);
const leaseMs = 90_000;
const staleMs = 2 * 60 * 60 * 1000;
const resumeMs = Math.min(staleMs, 15 * 60 * 1000);
const workDir = path.join(paths.cacheDir, '.komado-working');
const workName = /^((\d{13})-\d{20})-(codex|claude)-([a-f0-9]{16})(\.pending)?$/;
export const eventStamp = () => `${Date.now()}-${String(process.hrtime.bigint()).padStart(20, '0')}`;

// An absent boundary keeps manual hooks working. Removal disables delivery
// without forgetting setup choices. Reconnecting starts a fresh event stream,
// even if a reader slept through both changes or a stale hook is still running.
function enabled(cfg, provider, stamp) {
  const since = cfg.companionEventsSince;
  if (since === null) return false;
  if (stamp && typeof since === 'string' && stamp <= since && Number(since.slice(0, 13)) <= Date.now()) return false;
  return cfg.companionAgents == null || (Array.isArray(cfg.companionAgents) && cfg.companionAgents.includes(provider));
}

function classify(provider, event) {
  switch (event.hook_event_name) {
    case 'UserPromptSubmit': return 'working';
    case 'PermissionRequest': return 'permission';
    case 'PreToolUse': return questions.has(event.tool_name) ? 'question' : null;
    case 'Notification':
      if (provider !== 'claude') return null;
      if (event.notification_type === 'permission_prompt') return 'reminder';
      if (['elicitation_dialog', 'elicitation_url_dialog'].includes(event.notification_type)) return 'question';
      return null;
    case 'Stop': return 'done';
    case 'SessionStart':
    case 'SessionEnd':
    case 'Interrupt': return 'clear';
    default: return null;
  }
}

function privateDir(dir) {
  if (!cacheDirectoryAvailable()) return null;
  const st = fs.lstatSync(dir);
  return st.isDirectory() && (process.platform === 'win32' ||
    (st.uid === process.getuid() && !(st.mode & 0o077))) ? st : null;
}

// The hook stages an empty marker only for a listening reader. The first
// reader to observe the prompt promotes it. A Stop or question can cancel a
// pending marker before that poll, so a slow reader cannot revive a turn.
function stageWork(stamp, provider, tag) {
  try {
    if (!fs.existsSync(workDir)) {
      try { fs.mkdirSync(workDir, { mode: 0o700 }); }
      catch (err) { if (err.code !== 'EEXIST') return; } // another concurrent prompt
    }
    if (!privateDir(workDir)) return;
    const file = path.join(workDir, stamp + '-' + provider + '-' + tag + '.pending');
    fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
    return file;
  } catch { /* recovery is optional, event delivery still works */ }
}

function observeWork(stamp, provider, tag) {
  try {
    if (!privateDir(workDir)) return;
    const file = path.join(workDir, stamp + '-' + provider + '-' + tag);
    fs.renameSync(file + '.pending', file);
  } catch { /* already observed, cancelled or unavailable */ }
}

// Only a recent working badge survives a restart. Never restore an alert,
// desktop ticket or hook payload. Sweep even when the last pane has closed.
function sweepWork(cfg, clearKey, restore) {
  try {
    if (!privateDir(workDir)) return;
    for (const name of fs.readdirSync(workDir).sort()) {
      const match = workName.exec(name);
      if (!match) continue;
      const [, stamp, time, provider, tag, pending] = match;
      const age = Date.now() - Number(time);
      const file = path.join(workDir, name);
      try {
        if (clearKey === provider + tag || !enabled(cfg, provider, stamp) ||
            age < 0 || age > (pending ? leaseMs : resumeMs)) {
          // A reader could have promoted a pending marker since readdir.
          // Remove both names for this exact stamp before a later event.
          fs.rmSync(file, { force: true });
          if (pending) fs.rmSync(file.slice(0, -pending.length), { force: true });
        } else if (!pending && restore) {
          const st = fs.lstatSync(file);
          if (st.isFile() && st.size === 0) restore(provider, tag, Number(time));
        }
      } catch { /* a concurrent hook may have cleared it */ }
    }
  } catch { /* no private working-state directory */ }
}

// Run only after a successful settings transaction, even with no reader open.
export function pruneWorkingBadges() {
  sweepWork(refreshConfig());
}

function removeMailbox(dir) {
  try {
    if (!privateDir(dir)) return;
    for (const name of fs.readdirSync(dir)) {
      if (name === pulse || eventName.test(name)) fs.unlinkSync(path.join(dir, name));
    }
    fs.rmdirSync(dir);
  } catch { /* another reader or uninstall may already have removed it */ }
}

// Each reader pulses its own temporary directory. A crashed reader cannot
// accumulate hook events, and a new reader never replays earlier alerts.
function liveMailboxes({ cleanup = true } = {}) {
  if (!cacheDirectoryAvailable()) return [];
  const active = [];
  const names = fs.readdirSync(paths.cacheDir);
  for (const name of names) {
    if (!mailboxName.test(name)) continue;
    const dir = path.join(paths.cacheDir, name);
    try {
      if (!privateDir(dir)) continue;
      // Writes change the directory's own mtime, so only the reader can renew
      // the pulse. A steady stream of hooks cannot keep a crashed reader alive.
      const st = fs.lstatSync(path.join(dir, pulse));
      if (!st.isFile()) continue;
      if (Date.now() - st.mtimeMs <= leaseMs) active.push(dir);
      else if (cleanup) removeMailbox(dir);
    } catch { /* racing a close */ }
  }
  if (!cleanup) return active;
  // All readers may have closed before the next poll. Tickets have no
  // contents or session identifiers. Sweep abandoned tickets with the lease.
  for (const name of names) {
    const match = ticketName.exec(name);
    if (!match || (active.length && Date.now() - Number(match[1]) <= leaseMs)) continue;
    try { fs.unlinkSync(path.join(paths.cacheDir, name)); } catch { /* already claimed */ }
  }
  return active;
}

// Diagnostics can confirm a heartbeat, not that a process is still alive.
export function hasRecentMonitor() {
  try { return liveMailboxes({ cleanup: false }).length > 0; }
  catch { return false; }
}

// An earlier reader can quit before polling, or leave a live-looking
// mailbox after a crash. Let the first *consumer* take the single desktop
// request by unlinking an empty ticket, with no dependency on reader order.
function claimDesktop(stamp) {
  try {
    fs.unlinkSync(ticketPath(stamp));
    return true;
  } catch { return false; }
}

// A hook is strictly observational. Consume stdin even for a disabled event,
// always exit quietly, and never put desktop latency on the agent's path.
export async function runHook(provider, input = process.stdin) {
  if (input.isTTY) return;
  try {
    const stamp = eventStamp();
    const chunks = [];
    let size = 0;
    const limit = 4 * 1024 * 1024;
    for await (const chunk of input) {
      size += Buffer.byteLength(chunk);
      if (size <= limit) chunks.push(Buffer.from(chunk));
    }
    if (size > limit || isPersistenceDisabled() || !Object.hasOwn(labels, provider)) return;
    const event = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const id = event?.session_id;
    if (typeof id !== 'string' || !id.trim() || id.length > 1024) return;
    const kind = classify(provider, event);
    if (!kind || !cacheDirectoryAvailable()) return;
    const cfg = refreshConfig();
    if (!enabled(cfg, provider, stamp)) {
      sweepWork(cfg);
      return;
    }
    const tag = fingerprint(id);
    sweepWork(cfg, provider + tag);
    const recipients = liveMailboxes();
    if (!recipients.length) return;
    const request = kind === 'done' ? event.turn_id : event.tool_use_id ?? event.tool_call_id;
    const token = typeof request === 'string' && request ? fingerprint(request) : 'none';
    const pending = kind === 'working' && stageWork(stamp, provider, tag);
    const direct = recipients.length === 1;
    let ticket = false;
    if (!direct && kind !== 'clear' && kind !== 'working') {
      try {
        fs.writeFileSync(ticketPath(stamp), '', { flag: 'wx', mode: 0o600 });
        ticket = true;
      } catch { /* still deliver badges */ }
    }
    const name = [stamp, provider, tag, kind, token, Number(direct)].join('-');
    let sent = false;
    for (const dir of recipients) {
      try {
        fs.writeFileSync(path.join(dir, name), '', { flag: 'wx', mode: 0o600 });
        sent = true;
      } catch { /* reader closed between enumeration and delivery */ }
    }
    if (!sent && ticket) fs.unlinkSync(ticketPath(stamp));
    if (!sent && pending) fs.unlinkSync(pending);
  } catch { /* malformed input, uninstalled app or unavailable cache */ }
}

const priority = { attention: 3, done: 2, working: 1 };
const descriptions = { permission: 'approve?', question: 'input?', done: 'done', working: 'working' };
const empty = { badge: '', tone: 'idle', alerts: [] };

export function createMonitor() {
  const listeners = new Set();
  const sessions = new Map();
  const lifetime = new AbortController();
  let snapshot = empty;
  let dir;
  let timer;
  let lastPulse = Date.now();
  let closed = false;
  let lastConfig;

  function publish(cfg, unavailable = false) {
    if (unavailable) {
      if (snapshot.unavailable) return;
      snapshot = { ...empty, unavailable: true };
      for (const fn of listeners) fn();
      return;
    }
    const visible = [];
    for (const [key, item] of sessions) {
      if (Date.now() - item.at > staleMs || !enabled(cfg, item.provider) ||
          (item.tone === 'attention' && !cfg.notifyInput) || (item.tone === 'done' && !cfg.notifyDone)) sessions.delete(key);
      else if (!item.acknowledged) visible.push(item);
    }
    visible.sort((a, b) => priority[b.tone] - priority[a.tone] || b.at - a.at);
    const top = visible[0];
    const alerts = visible.filter((s) => s.tone !== 'working').map((s) => s.label);
    const extra = visible.length > 1 ? ` +${visible.length - 1}` : '';
    const badge = top && cfg.agentBadge ? top.label + extra : '';
    const tone = top?.tone ?? 'idle';
    if (!snapshot.unavailable && snapshot.badge === badge && snapshot.tone === tone &&
        snapshot.alerts.length === alerts.length && alerts.every((s, i) => snapshot.alerts[i] === s)) return;
    snapshot = { badge, tone, alerts };
    for (const fn of listeners) fn();
  }

  function receive(match, cfg) {
    const [, stamp, time, provider, tag, event, token, direct] = match;
    const kind = event === 'reminder' ? 'permission' : event;
    const desktop = kind !== 'clear' && kind !== 'working' && (direct === '1' || claimDesktop(stamp));
    const at = Number(time);
    const key = provider + tag;
    if (Math.abs(Date.now() - at) > leaseMs || !enabled(cfg, provider, stamp)) return;
    const prior = sessions.get(key);
    if (prior && at < prior.at) return;
    if (prior?.kind === kind) {
      // A delayed Claude permission_prompt can follow the original request.
      // Two real approvals with no IDs must both get through.
      if (token !== 'none' && token === prior.token) return;
      if (event === 'reminder' && at - prior.at < 30_000) return;
      if (kind === 'done' && token === 'none' && at - prior.at < 10_000) return;
    }
    const tone = kind === 'done' ? 'done' : kind === 'working' ? 'working' : 'attention';
    if (kind === 'clear' || (tone === 'done' && !cfg.notifyDone) ||
        (tone === 'attention' && !cfg.notifyInput)) {
      sessions.delete(key);
      return;
    }
    const label = `${labels[provider]} #${tag.slice(0, 4)} ${descriptions[kind]}`;
    if (kind === 'working') observeWork(stamp, provider, tag);
    sessions.set(key, { provider, at, kind, label, tone, token });
    if (desktop && cfg.desktopNotifications) {
      sendNotification(tone, provider, lifetime.signal).catch(() => {}); // reader alerts still work
    }
  }

  function openMailbox() {
    if (!cacheDirectoryAvailable()) throw Error('Companion cache unavailable.');
    const next = fs.mkdtempSync(path.join(paths.cacheDir, 'companion-'));
    try {
      fs.writeFileSync(path.join(next, pulse), '', { flag: 'wx', mode: 0o600 });
    } catch (err) {
      removeMailbox(next);
      throw err;
    }
    dir = next;
    lastPulse = Date.now();
  }

  function poll() {
    if (closed || isPersistenceDisabled()) return;
    // Notification and badge switches can change in another Komado process
    // between hook delivery and this poll, or while an alert remains visible.
    const cfg = refreshConfig();
    if (cfg !== lastConfig || Date.now() - lastPulse > leaseMs / 3) {
      if (cfg.companionEventsSince !== lastConfig.companionEventsSince) sessions.clear();
      sweepWork(cfg);
      lastConfig = cfg;
    }
    try {
      // A suspended machine may resume with an expired mailbox. Never create
      // the parent directory here, even if the app was removed while asleep.
      if (!dir || !fs.existsSync(dir)) openMailbox();
      if (!privateDir(dir)) return publish(cfg, true);
      if (Date.now() - lastPulse > leaseMs / 3) {
        const marker = path.join(dir, pulse);
        if (fs.lstatSync(marker).isFile()) fs.utimesSync(marker, new Date(), new Date());
        lastPulse = Date.now();
      }
      for (const name of fs.readdirSync(dir).sort()) {
        const match = eventName.exec(name);
        if (!match) continue;
        fs.unlinkSync(path.join(dir, name));
        receive(match, cfg);
      }
    } catch { return publish(cfg, true); }
    publish(cfg);
  }

  function close() {
    if (closed) return;
    closed = true;
    lifetime.abort(); // a slow desktop helper must not delay quitting
    clearInterval(timer);
    process.removeListener('exit', close);
    listeners.clear();
    sessions.clear();
    snapshot = empty;
    if (dir) {
      removeMailbox(dir);
      try { liveMailboxes(); } catch { /* the cache may have been uninstalled */ }
    }
  }

  if (!isPersistenceDisabled()) {
    lastConfig = refreshConfig();
    try {
      liveMailboxes(); // clean up stale readers on the next launch
      openMailbox();
      sweepWork(lastConfig, null, (provider, tag, at) => {
        sessions.set(provider + tag, {
          provider, at, kind: 'working', tone: 'working', token: 'none',
          label: labels[provider] + ' #' + tag.slice(0, 4) + ' working',
        });
      });
      publish(lastConfig);
    } catch { publish(lastConfig, true); }
    // Keep trying if the cache becomes accessible after startup.
    timer = setInterval(poll, 400);
    timer.unref?.();
    process.once('exit', close);
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(fn) {
      if (!closed) listeners.add(fn);
      return () => listeners.delete(fn);
    },
    acknowledge() {
      if (closed) return;
      for (const item of sessions.values()) {
        if (item.tone !== 'working') item.acknowledged = true;
      }
      publish(getConfig(), snapshot.unavailable);
    },
    close,
  };
}

export async function testNotification() {
  return sendNotification('test');
}
