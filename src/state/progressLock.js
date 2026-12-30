import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

// A running PID can belong to a different process after a crash. On Linux
// (including WSL), identify a process by boot and its start tick. Elsewhere,
// or if procfs is restricted, leave a live or uncertain PID alone.
function lifetime(pid) {
  if (process.platform !== 'linux') return '';
  try {
    const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
    // Field 2 may contain spaces and parentheses. Field 22 is starttime.
    const start = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[19];
    if (boot && /^\d+$/.test(start)) return createHash('sha256').update(boot + ':' + start).digest('hex').slice(0, 24);
  } catch { /* the PID check remains available */ }
  return '';
}
const self = lifetime(process.pid);

// A rename of progress.json prevents torn reads but doesn't serialize the
// read/merge/write. Publish a *nonempty* lock directory in a single rename.
// A stale observer may remove only the unique filename it actually inspected.
// rmdir never removes a new owner's nonempty lock, even with two rescuers.
function release(lock, owner) {
  if (owner) fs.unlinkSync(path.join(lock, owner));
  try { fs.rmdirSync(lock); }
  catch (err) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(err.code)) throw err;
  }
}

function recover(lock) {
  try {
    const info = fs.lstatSync(lock);
    if (!info.isDirectory()) return false;
    const files = fs.readdirSync(lock);
    if (!files.length) {
      release(lock);
      return true;
    }
    if (files.length !== 1) return false;
    const match = /^([1-9]\d*)-[a-zA-Z0-9]{6}(?:-([0-9a-f]{24}))?$/.exec(files[0]);
    if (!match) return false;
    const pid = Number(match[1]);
    try {
      process.kill(pid, 0);
      const actual = lifetime(pid);
      if (!actual || !match[2] || match[2] === actual) return false;
    } catch (err) {
      if (err.code !== 'ESRCH') return false;
    }
    release(lock, files[0]);
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return true;
    throw err;
  }
}

// Debounced saves yield immediately. Only a final flush waits for a writer.
// This protocol is for processes sharing one local home and PID namespace.
export function acquireProgressLock(file, wait) {
  const lock = file + '.lock';
  const staging = fs.mkdtempSync(lock + '-');
  const owner = process.pid + '-' + staging.slice(-6) + (self ? '-' + self : '');
  let held = false;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  try {
    fs.writeFileSync(path.join(staging, owner), '');
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        fs.renameSync(staging, lock);
        held = true;
        return () => release(lock, owner);
      } catch (err) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(err.code)) throw err;
        if (recover(lock)) continue;
        if (!wait) break;
        Atomics.wait(pause, 0, 0, 5);
      }
    }
    return null;
  } finally {
    if (!held) {
      fs.rmSync(path.join(staging, owner), { force: true });
      fs.rmdirSync(staging);
    }
  }
}
