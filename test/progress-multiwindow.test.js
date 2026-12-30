import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let home, file;
const windows = [];
const position = (mangaId, page) => ({ mangaId, source: 'local', chapterId: mangaId + '-1', page });
async function openWindow() {
  vi.resetModules();
  const store = await import('../src/state/store.js');
  windows.push(store);
  store.getAllProgress();
  return store;
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'komado-progress-'));
  file = path.join(home, 'progress.json');
  vi.stubEnv('KOMADO_HOME', home);
});
afterEach(() => {
  for (const store of windows.splice(0)) {
    store.disablePersistence();
    process.removeListener('exit', store.flushProgress);
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

it('does not let quitting an idle window erase titles read in another window', async () => {
  const active = await openWindow();
  const idle = await openWindow();
  active.setProgress('local:a', position('a', 1));
  active.flushProgress();
  const before = fs.readFileSync(file);
  idle.flushProgress();
  expect(fs.readFileSync(file)).toEqual(before);
  expect(idle.getProgress('local:a')).toMatchObject({ page: 1 });
});

it('merges pending titles and keeps the most recent page when saves arrive out of order', async () => {
  const a = await openWindow();
  const b = await openWindow();
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  a.setProgress('local:a', position('a', 5));
  a.setProgress('local:b', position('b', 12));
  clock.mockReturnValue(now + 1);
  b.setProgress('local:b', position('b', 3));
  b.setProgress('local:c', position('c', 6));
  b.flushProgress();
  expect(a.getProgress('local:a').page).toBe(5);
  a.flushProgress();
  expect(b.getAllProgress()).toHaveLength(3);
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({
    'local:a': { page: 5 }, 'local:b': { page: 3 }, 'local:c': { page: 6 },
  });
});

it.each(['{', '[]', 'null'])('leaves damaged history %s intact and allows a later retry', async bad => {
  fs.writeFileSync(file, bad);
  const store = await openWindow();
  store.setProgress('local:a', position('a', 9));
  store.flushProgress();
  expect(fs.readFileSync(file, 'utf8')).toBe(bad);
  fs.writeFileSync(file, JSON.stringify({ 'local:b': position('b', 4) }));
  store.flushProgress();
  expect(store.getAllProgress()).toHaveLength(2);
  expect(store.getProgress('local:a').page).toBe(9);
});

it('recovers from a stale save lock but never recreates data after disabling persistence', async () => {
  const store = await openWindow();
  fs.mkdirSync(file + '.lock');
  fs.utimesSync(file + '.lock', 1, 1);
  store.setProgress('local:a', position('a', 3));
  store.flushProgress();
  expect(fs.existsSync(file + '.lock')).toBe(false);
  expect(fs.existsSync(file)).toBe(true);
  store.setProgress('local:a', position('a', 4));
  store.disablePersistence();
  fs.rmSync(home, { recursive: true, force: true });
  store.flushProgress();
  expect(fs.existsSync(home)).toBe(false);
});

it.each([0, -86_400_000])('orders overlapping opens when wall time changes by %i ms', async delta => {
  const first = await openWindow();
  const later = await openWindow();
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  first.setProgress('local:a', position('a', 10));
  clock.mockReturnValue(now + delta);
  later.setProgress('local:a', position('a', 2));
  later.flushProgress();
  first.flushProgress();
  expect(first.getProgress('local:a').page).toBe(2);
  expect(later.getProgress('local:a').page).toBe(2);
});

it('accepts a new open after a clock reset or reboot and tolerates bad rows without rewriting them', async () => {
  const bad = { updatedAt: { toString: 1 }, mangaTitle: {}, source: [] };
  fs.writeFileSync(file, JSON.stringify({
    'broken': bad,
    'local:a': { ...position('a', 0.5), updatedAt: 9999999999999, openedAtNs: '9999999999999999999' },
  }));
  const store = await openWindow();
  expect(store.getAllProgress()).toMatchObject([{ page: 0 }]);
  store.setProgress('local:a', position('a', 7));
  store.flushProgress();
  const after = JSON.parse(fs.readFileSync(file));
  expect(after.broken).toEqual(bad);
  expect(after['local:a'].page).toBe(7);
});

it('keeps the last complete file and lets simultaneous writers recover an interrupted rename', async () => {
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const source = new URL('../src/state/store.js', import.meta.url).href;
  const store = await openWindow();
  store.setProgress('local:a', position('a', 6));
  store.flushProgress();
  const before = fs.readFileSync(file);
  // Simulate process termination precisely after the temp write, while the
  // process still owns the lock. No wall clock or system process is changed.
  function writer(id) {
    const script = `
      import fs from 'node:fs';
      import * as store from ${JSON.stringify(source)};
      const id = ${JSON.stringify(id)};
      if (id === 'interrupted') {
        const rename = fs.renameSync;
        fs.renameSync = (from, to) => {
          if (to.endsWith('progress.json')) {
            store.disablePersistence();
            process.exit(73);
          }
          return rename(from, to);
        };
      }
      process.send('ready');
      process.once('message', () => {
        store.setProgress('local:' + id, {source:'local',mangaId:id,chapterId:id+'-1',page:4});
        store.flushProgress();
        process.disconnect();
      });`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script],
      { env: { ...process.env, KOMADO_HOME: home }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    return { child, ready: once(child, 'message'), done: once(child, 'exit') };
  }
  const interrupted = writer('interrupted');
  await interrupted.ready;
  interrupted.child.send('flush');
  expect((await interrupted.done)[0]).toBe(73);
  expect(fs.readFileSync(file)).toEqual(before);
  expect(fs.readdirSync(file + '.lock')).toHaveLength(1);
  const writers = ['b', 'c', 'd'].map(writer);
  await Promise.all(writers.map(w => w.ready));
  for (const w of writers) w.child.send('flush');
  expect(await Promise.all(writers.map(async w => (await w.done)[0]))).toEqual([0, 0, 0]);
  expect(Object.keys(JSON.parse(fs.readFileSync(file))).sort()).toEqual(['local:a', 'local:b', 'local:c', 'local:d']);
  expect(fs.existsSync(file + '.lock')).toBe(false);
}, 10000);

it('keeps the first committed winner if both clocks are exactly tied', async () => {
  const first = await openWindow();
  const second = await openWindow();
  const wall = vi.spyOn(Date, 'now').mockReturnValue(1000);
  const ticks = vi.spyOn(process.hrtime, 'bigint').mockReturnValue(123n);
  try {
    first.setProgress('local:a', position('a', 3));
    second.setProgress('local:a', position('a', 7));
  } finally { wall.mockRestore(); ticks.mockRestore(); }
  second.flushProgress();
  first.flushProgress();
  expect(first.getProgress('local:a').page).toBe(7);
});

it.runIf(process.platform === 'linux' && fs.existsSync('/proc/sys/kernel/random/boot_id'))(
  'preserves a live writer but recovers when the same PID has a different process lifetime', async () => {
    const { acquireProgressLock } = await import('../src/state/progressLock.js');
    const release = acquireProgressLock(file, false);
    expect(typeof release).toBe('function');
    try {
      expect(acquireProgressLock(file, false)).toBeNull();
    } finally { release(); }
    fs.mkdirSync(file + '.lock');
    fs.writeFileSync(path.join(file + '.lock', process.pid + '-ABCdef-' + '0'.repeat(24)), '');
    const store = await openWindow();
    store.setProgress('local:a', position('a', 8));
    store.flushProgress();
    expect(JSON.parse(fs.readFileSync(file))['local:a'].page).toBe(8);
    expect(fs.existsSync(file + '.lock')).toBe(false);
  },
);

it.each([['writeFileSync', 'ENOSPC', 'disk space'], ['renameSync', 'EACCES', 'permissions']])(
  'keeps the last save through %s %s and retries the unsaved page', async (method, code, reason) => {
    const store = await openWindow();
    store.setProgress('local:a', position('a', 1));
    store.flushProgress();
    const good = fs.readFileSync(file);
    store.setProgress('local:a', position('a', 6));
    const orig = fs[method];
    const fail = vi.spyOn(fs, method).mockImplementation((...args) => {
      const target = method === 'renameSync' ? args[1] === file
        : String(args[0]).startsWith(file + '.') && String(args[0]).endsWith('.tmp');
      if (!target) return orig(...args);
      if (method === 'writeFileSync') orig(args[0], '{', args[2]);
      throw Object.assign(Error('fixture'), { code });
    });
    try {
      expect(store.flushProgress()).toBe(false);
      expect(store.getHistoryProblem()).toContain(reason);
      expect(store.getProgress('local:a').page).toBe(6);
      expect(fs.readFileSync(file)).toEqual(good);
      expect(fs.readdirSync(home).filter(n => n.endsWith('.tmp') || n.endsWith('.lock'))).toEqual([]);
    } finally { fail.mockRestore(); }
    expect(store.flushProgress()).toBe(true);
    expect(JSON.parse(fs.readFileSync(file))['local:a'].page).toBe(6);
    expect(store.getHistoryProblem()).toBe('');
  },
);

it.skipIf(process.platform === 'win32')('respects a read-only history file and keeps a private mode on retry', async () => {
  const store = await openWindow();
  fs.writeFileSync(file, '{}', { mode: 0o400 });
  store.setProgress('local:a', position('a', 1));
  expect(store.flushProgress()).toBe(false);
  expect(fs.readFileSync(file, 'utf8')).toBe('{}');
  fs.chmodSync(file, 0o600);
  expect(store.flushProgress()).toBe(true);
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
});

it('never reclaims a delayed live holder even with simultaneous contenders and stale-looking timestamps', async () => {
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const { acquireProgressLock } = await import('../src/state/progressLock.js');
  const release = acquireProgressLock(file, false);
  const lock = file + '.lock';
  const marker = fs.readdirSync(lock)[0];
  const source = new URL('../src/state/progressLock.js', import.meta.url).href;
  try {
    fs.utimesSync(path.join(lock, marker), 1, 1);
    fs.utimesSync(lock, 1, 1);
    const script = `
      import { acquireProgressLock } from ${JSON.stringify(source)};
      const release = acquireProgressLock(${JSON.stringify(file)}, true);
      if (release) { release(); process.exitCode = 3; }
    `;
    const exits = await Promise.all(Array.from({ length: 3 }, async () => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script]);
      return (await once(child, 'exit'))[0];
    }));
    expect(exits).toEqual([0, 0, 0]);
    expect(fs.readdirSync(lock)).toEqual([marker]);
  } finally { release(); }
  const next = acquireProgressLock(file, false);
  expect(typeof next).toBe('function');
  next();
}, 10000);

it('leaves a possibly live holder untouched when identity cannot be read', async () => {
  const { acquireProgressLock } = await import('../src/state/progressLock.js');
  const lock = file + '.lock';
  fs.mkdirSync(lock);
  const marker = process.pid + '-ABCdef-' + '0'.repeat(24);
  fs.writeFileSync(path.join(lock, marker), '');
  const orig = fs.readFileSync;
  vi.spyOn(fs, 'readFileSync').mockImplementation((name, ...args) => {
    if (String(name).startsWith('/proc/')) throw Object.assign(Error('denied'), { code: 'EACCES' });
    return orig(name, ...args);
  });
  expect(acquireProgressLock(file, false)).toBeNull();
  expect(fs.readdirSync(lock)).toEqual([marker]);
  vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(Error('unknown'), { code: 'EPERM' }); });
  expect(acquireProgressLock(file, false)).toBeNull();
  expect(fs.readdirSync(lock)).toEqual([marker]);
});
