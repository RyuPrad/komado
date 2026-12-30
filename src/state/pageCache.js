import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { paths } from '../config.js';
import { getConfig, isPersistenceDisabled } from './store.js';
import { logger } from '../lib/logger.js';

// On-disk cache of remote page images, so a chapter read once isn't downloaded
// again in a later session. Keys come from the source and must name the image
// itself - never a URL carrying a short-lived token - and files are named by a
// hash of the key. Past the configured cap, least-recently-read files go first.

const MB = 1024 * 1024;
const capBytes = () => Math.max(0, Number(getConfig().pageCacheMB) || 0) * MB;
const enabled = () => capBytes() > 0 && !isPersistenceDisabled();
const fileFor = (key) => path.join(paths.pageCacheDir, `${createHash('sha256').update(key).digest('hex')}.img`);

const pageName = /^[0-9a-f]{64}\.img$/;
const tempName = /^[0-9a-f]{64}\.img\.\d+\.tmp$/;
let generation = 0;

// Don't follow a redirected cache or replace a regular file at its path.
function cacheDirectory() {
  for (const dir of [paths.cacheDir, paths.pageCacheDir]) {
    const info = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!info) return false;
    if (!info.isDirectory()) throw Error('Expected an ordinary page cache directory.');
  }
  return true;
}

// Cheap header and end checks catch truncated downloads without decoding
// every image twice. The actual renderer still validates image content.
const pngEnd = Buffer.from('0000000049454e44ae426082', 'hex');
const jpegEnd = Buffer.from([0xff, 0xd9]);
function looksLikeImage(buf) {
  if (!buf || buf.length < 12) return false;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return buf.includes(jpegEnd, 3);
  if (buf.readUInt32BE(0) === 0x89504e47) return buf.includes(pngEnd, 8);
  if (buf.toString('latin1', 0, 4) === 'GIF8') return buf.at(-1) === 0x3b;
  return buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP'
    && buf.readUInt32LE(4) + 8 === buf.length;
}

// An image can pass the cheap format checks but fail in the decoder. A
// download might still be queued for writing, or a different window might
// already have replaced those bytes with a good copy.
const rejectedImages = new WeakSet();
export async function discardCachedPage(key, buf) {
  if (!key || !Buffer.isBuffer(buf)) return;
  rejectedImages.add(buf);
  await inspectCachedPage(key, buf);
}

export function readCachedPage(key) {
  return inspectCachedPage(key);
}

async function inspectCachedPage(key, rejected) {
  if (!key || !enabled()) return null;
  const file = fileFor(key);
  let handle;
  try {
    if (!cacheDirectory()) return null;
    const st = await fsp.lstat(file);
    if (!st.isFile() || st.nlink !== 1) return null;
    handle = await fsp.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > capBytes()) return null;
    const buf = await handle.readFile();
    if (rejected && !buf.equals(rejected)) return null;
    if (rejected || !looksLikeImage(buf)) {
      // A different reader may already have repaired this key.
      await handle.close();
      handle = null;
      if (!cacheDirectory()) return null;
      const current = fs.lstatSync(file, { throwIfNoEntry: false });
      if (current?.ino === info.ino && current.dev === info.dev && current.size === info.size
          && current.mtimeMs === info.mtimeMs && current.ctimeMs === info.ctimeMs) fs.unlinkSync(file);
      return null;
    }
    const now = new Date();
    await handle.utimes(now, now).catch(() => {});
    return buf;
  } catch (err) {
    if (err.code !== 'ENOENT') logger.warn('page cache read failed', err);
    return null;
  } finally { await handle?.close().catch(() => {}); }
}

let writtenSinceSweep = 0;
let swept = false;

// Fire-and-forget. The write happens off the caller's path, but synchronously
// once it starts: performUninstall() is synchronous too, so a cache write can
// never interleave with it and recreate the data directory it is deleting.
export function writeCachedPage(key, buf) {
  if (!key || !enabled() || !looksLikeImage(buf)) return;
  const request = generation;
  setImmediate(() => {
    if (!enabled() || request !== generation || rejectedImages.has(buf) || buf.length > capBytes()) return;
    const file = fileFor(key);
    const tmp = `${file}.${process.pid}.tmp`; // rename makes a reader see all or nothing
    let created = false;
    try {
      if (!cacheDirectory()) fs.mkdirSync(paths.pageCacheDir, { recursive: true });
      const fd = fs.openSync(tmp, 'wx', 0o600);
      created = true;
      try { fs.writeFileSync(fd, buf); } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, file);
    } catch (err) {
      if (created) {
        try { if (cacheDirectory()) fs.unlinkSync(tmp); } catch { /* ignore */ }
      }
      logger.warn('page cache write failed', err);
      return;
    }
    // Sweep once per process (a lowered cap applies on the next read session),
    // then after every 1/16 of the cap written (at least 8MB).
    writtenSinceSweep += buf.length;
    if (!swept || writtenSinceSweep >= Math.max(8 * MB, capBytes() / 16)) {
      swept = true;
      writtenSinceSweep = 0;
      sweepPageCache().catch((err) => logger.warn('page cache sweep failed', err));
    }
  });
}

// Bring the cache under its cap: least-recently-read files go first, down to
// 90% so the next few writes don't each trigger another sweep. Temp files a
// crash left behind are removed after an hour.
export async function sweepPageCache({ cap = capBytes() } = {}) {
  if (!cacheDirectory()) return;
  let names;
  try {
    names = await fsp.readdir(paths.pageCacheDir);
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }
  const entries = [];
  for (const name of names) {
    if (!pageName.test(name) && !tempName.test(name)) continue;
    const file = path.join(paths.pageCacheDir, name);
    const st = await fsp.lstat(file).catch(() => null);
    if (!st?.isFile()) continue;
    if (name.endsWith('.tmp')) {
      if (Date.now() - st.mtimeMs > 60 * 60 * 1000) await fsp.rm(file, { force: true }).catch(() => {});
      continue;
    }
    entries.push({ file, size: st.size, mtime: st.mtimeMs });
  }
  let total = entries.reduce((sum, e) => sum + e.size, 0);
  if (total <= cap) return;
  entries.sort((a, b) => a.mtime - b.mtime);
  for (const e of entries) {
    if (total <= cap * 0.9) break;
    try {
      await fsp.unlink(e.file);
      total -= e.size;
    } catch (err) {
      if (err.code === 'ENOENT') total -= e.size;
      else logger.warn('page eviction failed', err);
    }
  }
}

export async function pageCacheStats() {
  let files = 0;
  let bytes = 0;
  if (!cacheDirectory()) return { files, bytes };
  let names = [];
  try {
    names = await fsp.readdir(paths.pageCacheDir);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  for (const name of names) {
    if (!pageName.test(name)) continue;
    const st = await fsp.lstat(path.join(paths.pageCacheDir, name)).catch(err => {
      if (err.code !== 'ENOENT') throw err;
      return null;
    });
    if (st?.isFile()) {
      files += 1;
      bytes += st.size;
    }
  }
  return { files, bytes };
}

export function clearPageCache() {
  // Discard queued writes owned by this reader, including writes whose
  // setImmediate callback hasn't run yet. Leave unrelated files alone.
  generation++;
  try {
    if (!cacheDirectory()) return;
    for (const name of fs.readdirSync(paths.pageCacheDir)) {
      if (!pageName.test(name) && !tempName.test(name)) continue;
      fs.rmSync(path.join(paths.pageCacheDir, name), { force: true });
    }
    try { fs.rmdirSync(paths.pageCacheDir); }
    catch (err) { if (!['ENOTEMPTY', 'EEXIST', 'ENOENT'].includes(err.code)) throw err; }
  } catch (err) {
    logger.warn('page cache clear failed', err);
    throw Error('Could not clear the page cache. Check its folder and permissions.');
  }
}
