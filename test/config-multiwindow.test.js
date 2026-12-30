import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let home, file, store;
beforeEach(async () => {
  vi.resetModules();
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'komado-config-'));
  file = path.join(home, 'config.json');
  vi.stubEnv('KOMADO_HOME', home);
  vi.stubEnv('CODEX_HOME', path.join(home, 'codex'));
  fs.writeFileSync(file, JSON.stringify({ language: 'en', localLibraryPaths: [null, 'old'], extra: 7 }));
  store = await import('../src/state/store.js');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

it('serializes overlapping reader edits starting with the latest normalized lists', async () => {
  const source = new URL('../src/state/store.js', import.meta.url).href;
  const writer = id => {
    const script = `
      import { setConfig } from ${JSON.stringify(source)};
      const id = ${JSON.stringify(id)};
      process.send('ready');
      process.once('message', () => {
        setConfig(current => {
          // Widen the read/rename window so the other writer tries to enter.
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60);
          return {
            localLibraryPaths: [...current.localLibraryPaths, id],
            shortcuts: { ...current.shortcuts, [id]: [id[0]] },
            ...(id === 'help' ? {language: 'fr'} : {clickToAdvance: false}),
          };
        });
        process.disconnect();
      });`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script],
      { env: { ...process.env, KOMADO_HOME: home }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    return { child, ready: once(child, 'message'), done: once(child, 'exit') };
  };
  const writers = ['help', 'quit'].map(writer);
  await Promise.all(writers.map(w => w.ready));
  for (const writer of writers) writer.child.send('save');
  expect(await Promise.all(writers.map(async w => (await w.done)[0]))).toEqual([0, 0]);
  const saved = JSON.parse(fs.readFileSync(file));
  expect(saved).toMatchObject({
    language: 'fr', clickToAdvance: false, shortcuts: { help: ['h'], quit: ['q'] }, extra: 7,
  });
  expect(saved.localLibraryPaths.sort()).toEqual(['help', 'old', 'quit']);
  expect(fs.existsSync(file + '.lock')).toBe(false);
}, 10000);

it('observes removal of the settings file before the first external refresh', () => {
  expect(store.getConfig().localLibraryPaths).toEqual(['old']);
  fs.unlinkSync(file);
  expect(store.refreshConfig().localLibraryPaths).toEqual([]);
  expect(fs.existsSync(file)).toBe(false);
});

it.each(['{', 'null', '[]'])('keeps unreadable settings %s intact until a retry', damaged => {
  const before = store.getConfig();
  const notify = vi.fn();
  store.subscribeConfig(notify);
  fs.writeFileSync(file, damaged);
  expect(() => store.setConfig({ language: 'fr' })).toThrow(/config.json/);
  expect(fs.readFileSync(file, 'utf8')).toBe(damaged);
  expect(store.getConfig()).toBe(before);
  expect(notify).not.toHaveBeenCalled();
  expect(fs.existsSync(file + '.lock')).toBe(false);
  fs.writeFileSync(file, '{}');
  expect(store.setConfig({ language: 'fr' }).language).toBe('fr');
});

it('keeps parser excerpts out of setup and removal errors', async () => {
  const { setupPreview, removalPreview } = await import('../src/companion/setup.js');
  fs.writeFileSync(file, 'fixture-marker');
  for (const preview of [setupPreview, removalPreview]) {
    expect(preview).toThrow(/^Invalid Komado settings\. Check config\.json\.$/);
  }
  expect(fs.readFileSync(file, 'utf8')).toBe('fixture-marker');
});

it('releases the lock before notifying subscribers and ignores a broken observer after commit', () => {
  const seen = [];
  store.subscribeConfig(() => { throw Error('failed subscriber'); });
  store.subscribeConfig(() => seen.push([fs.existsSync(file + '.lock'), store.getConfig().language]));
  store.setConfig({ language: 'fr' });
  expect(seen).toEqual([[false, 'fr']]);
  expect(JSON.parse(fs.readFileSync(file)).language).toBe('fr');
});

it('rolls back hooks before releasing a failed settings transaction and allows retry', async () => {
  const { setupPreview } = await import('../src/companion/setup.js');
  const hooks = path.join(home, 'codex', 'hooks.json');
  const original = fs.readFileSync(file);
  const plan = setupPreview({ terminal: 'manual', agents: ['codex'] });
  const rename = fs.renameSync;
  const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (to === file) throw Object.assign(Error('disk full'), { code: 'ENOSPC' });
    return rename(from, to);
  });
  const unlink = fs.unlinkSync;
  let guarded = false;
  vi.spyOn(fs, 'unlinkSync').mockImplementation(name => {
    if (name === hooks) guarded = fs.existsSync(file + '.lock');
    return unlink(name);
  });
  expect(plan.apply).toThrow(/disk full/);
  expect(guarded).toBe(true);
  expect(fs.existsSync(hooks)).toBe(false);
  expect(fs.existsSync(file + '.lock')).toBe(false);
  expect(fs.readFileSync(file)).toEqual(original);
  expect(store.getConfig().companionManaged).toBeUndefined();
  spy.mockRestore();
  plan.apply();
  expect(fs.existsSync(hooks)).toBe(true);
  expect(store.getConfig().companionManaged[0].name).toBe('codex');
});
