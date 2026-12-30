import { afterAll, describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { render } from 'ink-testing-library';
import { Box } from 'ink';
import { UIContext } from '../src/ui-context.js';
import { SettingsScreen } from '../src/components/screens/SettingsScreen.js';
import { getConfig, setConfig } from '../src/state/store.js';

const scratch = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const home = mkdtempSync(join(tmpdir(), 'komado-settings-'));
  vi.stubEnv('KOMADO_HOME', home);
  return home;
});
afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(scratch, { recursive: true, force: true });
});

const ctx = { setTyping: () => {}, dimensions: { cols: 80, rows: 24 } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('SettingsScreen', () => {
  it('keeps a library draft through a failed save and retries with paths added in another window', async () => {
    setConfig({ localLibraryPaths: [] });
    const file = path.join(scratch, 'config.json');
    const before = fs.readFileSync(file);
    const folder = path.join(scratch, 'retry');
    const other = path.join(scratch, 'other');
    const view = render(
      <UIContext.Provider value={ctx}>
        <SettingsScreen params={{ section: 'library' }} />
      </UIContext.Provider>,
    );
    const rename = fs.renameSync;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === file) throw Object.assign(Error('disk full'), { code: 'ENOSPC' });
      return rename(from, to);
    });
    const press = async key => { view.stdin.write(key); await sleep(50); };
    try {
      await sleep(60);
      await press('\r');
      await press(folder);
      await press('\r');
      expect(view.lastFrame()).toContain('ENOSPC');
      expect(view.lastFrame()).toContain('retry');
      expect(getConfig().localLibraryPaths).toEqual([]);
      expect(fs.readFileSync(file)).toEqual(before);
      spy.mockRestore();
      fs.writeFileSync(file, JSON.stringify({ localLibraryPaths: [other] }));
      await press('\r');
      expect(getConfig().localLibraryPaths).toEqual([other, folder]);
      expect(view.lastFrame()).not.toContain('ENOSPC');
    } finally {
      spy.mockRestore();
      view.unmount();
      setConfig({ localLibraryPaths: [] });
    }
  });

  it('preserves paths added elsewhere and removes the highlighted path after a reorder', async () => {
    const [alpha, beta, gamma] = ['alpha', 'beta', 'gamma'].map(name => path.join(scratch, name));
    const otherWindow = localLibraryPaths => {
      fs.writeFileSync(path.join(scratch, 'config.json'), JSON.stringify({ localLibraryPaths }));
    };
    setConfig({ localLibraryPaths: [] });
    const view = render(
      <UIContext.Provider value={ctx}>
        <SettingsScreen params={{ section: 'library' }} />
      </UIContext.Provider>,
    );
    const press = async key => { view.stdin.write(key); await sleep(50); };
    try {
      await sleep(60);
      await press('\r');
      await press(beta);
      otherWindow([alpha]);
      await press('\r');
      expect(getConfig().localLibraryPaths).toEqual([alpha, beta]);
      await press('j'); // alpha
      otherWindow([gamma, alpha, beta]);
      await press('d');
      expect(getConfig().localLibraryPaths).toEqual([gamma, beta]);
      otherWindow([beta]); // gamma was the new first row, already removed elsewhere.
      await press('d');
      expect(getConfig().localLibraryPaths).toEqual([beta]);
    } finally {
      view.unmount();
      setConfig({ localLibraryPaths: [] });
    }
  });

  it('warns when saving an offline root, keeps it and rechecks it on demand', async () => {
    const folder = path.join(scratch, 'external');
    const view = render(
      <UIContext.Provider value={ctx}>
        <SettingsScreen params={{ section: 'library' }} />
      </UIContext.Provider>,
    );
    const press = async key => { view.stdin.write(key); await sleep(50); };
    try {
      await sleep(60);
      await press('\r');
      expect(view.lastFrame()).toContain('New library path');
      await press(folder);
      await press('\r');
      expect(view.lastFrame()).toContain('Missing folder');
      expect(view.lastFrame()).toContain('reconnect');
      expect(getConfig().localLibraryPaths).toEqual([folder]);
      fs.mkdirSync(folder);
      await press('j');
      await press('\r');
      expect(view.lastFrame()).toContain('Folder accessible');
      expect(view.lastFrame()).not.toContain('Missing folder');
      expect(getConfig().localLibraryPaths).toEqual([folder]);
      await press('d');
      expect(getConfig().localLibraryPaths).toEqual([]);
      expect(fs.existsSync(folder)).toBe(true);
    } finally {
      view.unmount();
    }
  });

  it('keeps a short terminal menu bounded and its final action reachable', async () => {
    const dimensions = { cols: 80, rows: 8 };
    const { lastFrame, stdin, stdout, unmount } = render(
      <UIContext.Provider value={{ ...ctx, dimensions }}>
        <Box paddingX={1} flexDirection="column"><SettingsScreen /></Box>
      </UIContext.Provider>,
    );
    Object.defineProperty(stdout, 'columns', { value: 80 });
    stdout.emit('resize');
    try {
      await sleep(80);
      expect(lastFrame().split('\n').length).toBeLessThanOrEqual(7);
      stdin.write('G');
      await sleep(40);
      expect(lastFrame()).toContain('› Advanced');
      expect(lastFrame().split('\n').length).toBeLessThanOrEqual(7);
    } finally {
      unmount();
    }
  });

  it('renders without an infinite render loop', async () => {
    // React logs "Maximum update depth exceeded" via console.error when a child
    // effect setState-loops (the SettingsScreen × List regression). Capture it.
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const { lastFrame, unmount } = render(
      <UIContext.Provider value={ctx}>
        <SettingsScreen />
      </UIContext.Provider>,
    );
    await sleep(150);
    const frame = lastFrame();
    const errors = errSpy.mock.calls.map((c) => String(c[0]));
    unmount();
    errSpy.mockRestore();

    expect(errors.some((m) => /Maximum update depth/.test(m))).toBe(false);
    expect(frame).toContain('Reading');
    expect(frame).toContain('Settings / Standalone');
  });

  it('shows the page cache size and how much of it is in use', async () => {
    const { lastFrame, unmount } = render(
      <UIContext.Provider value={ctx}>
        <SettingsScreen params={{ section: 'storage' }} />
      </UIContext.Provider>,
    );
    try {
      await sleep(150);
      expect(lastFrame()).toMatch(/Page cache limit\s+512 MB/);
      expect(lastFrame()).toMatch(/Clear page cache\s+\d+(\.\d)? MB used/);
    } finally {
      unmount();
    }
  });

  it('shows the type-to-confirm prompt when Uninstall is selected', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { lastFrame, stdin, unmount } = render(
      <UIContext.Provider value={ctx}>
        <SettingsScreen params={{ section: 'advanced' }} />
      </UIContext.Provider>,
    );
    await sleep(80);
    stdin.write('G');   // jump to the last row - "Uninstall komado…"
    await sleep(30);
    stdin.write('\r');  // select it → confirmation (does NOT delete anything)
    await sleep(80);
    const frame = lastFrame();
    const errors = errSpy.mock.calls.map((c) => String(c[0]));
    unmount();
    errSpy.mockRestore();

    expect(errors.some((m) => /Maximum update depth/.test(m))).toBe(false);
    expect(frame).toContain('Uninstall komado');
    expect(frame).toContain('to confirm');
  });
});

it('remeasures after partial cache deletion, distinguishes unavailable usage, and retries', async () => {
  const pages = path.join(scratch, 'cache', 'pages');
  fs.mkdirSync(pages, { recursive: true });
  for (const id of ['a', 'b', 'c']) fs.writeFileSync(path.join(pages, id.repeat(64) + '.img'), Buffer.alloc(1024 * 1024));
  const view = render(
    <UIContext.Provider value={ctx}><SettingsScreen params={{ section: 'storage' }} /></UIContext.Provider>,
  );
  const original = fs.rmSync;
  let remaining = 1;
  const remove = vi.spyOn(fs, 'rmSync').mockImplementation((file, ...args) => {
    if (path.dirname(file) === pages && !remaining--) throw Object.assign(Error('denied'), { code: 'EACCES' });
    return original(file, ...args);
  });
  const read = fs.promises.readdir;
  let unreadable = false;
  const list = vi.spyOn(fs.promises, 'readdir').mockImplementation(async (dir, ...args) => {
    if (dir === pages && unreadable) throw Object.assign(Error('denied'), { code: 'EACCES' });
    return read(dir, ...args);
  });
  const see = text => vi.waitFor(() => expect(view.lastFrame()).toContain(text), { interval: 15 });
  try {
    await see('3.0 MB used');
    view.stdin.write('j');
    await sleep(30);
    view.stdin.write('\r');
    await see('Could not clear');
    await see('2.0 MB used');
    expect(view.lastFrame()).not.toContain('cache cleared.');
    remaining = 1;
    unreadable = true;
    view.stdin.write('\r');
    await see('unavailable');
    expect(view.lastFrame()).not.toContain('MB used');
    expect(view.lastFrame()).not.toContain('cache cleared.');
    unreadable = false;
    remaining = 2;
    view.stdin.write('\r');
    await see('Page cache cleared.');
    expect(view.lastFrame()).toContain('0.0 MB used');
  } finally { remove.mockRestore(); list.mockRestore(); view.unmount(); }
});

it('reports a denied logout, keeps the session, and allows retry', async () => {
  const { setCredentials, getCredentials } = await import('../src/state/store.js');
  const file = path.join(scratch, 'credentials.json');
  setCredentials({ clientId: 'client', clientSecret: 's', refreshToken: 'r' });
  const view = render(<UIContext.Provider value={ctx}>
    <SettingsScreen params={{ section: 'mangadex' }} />
  </UIContext.Provider>);
  const remove = fs.rmSync;
  const deny = vi.spyOn(fs, 'rmSync').mockImplementation((name, ...options) => {
    if (name === file) throw Object.assign(Error('denied'), { code: 'EACCES' });
    return remove(name, ...options);
  });
  try {
    await vi.waitFor(() => expect(view.stdin.listenerCount('readable')).toBeGreaterThan(0));
    expect(view.lastFrame()).toContain('Log out');
    view.stdin.write('\r');
    await vi.waitFor(() => expect(view.lastFrame()).toContain('Could not log out'));
    expect(getCredentials()).toBeTruthy();
    expect(fs.existsSync(file)).toBe(true);
    deny.mockRestore();
    view.stdin.write('\r');
    await vi.waitFor(() => expect(view.lastFrame()).toContain('Log in to MangaDex'));
    expect(fs.existsSync(file)).toBe(false);
  } finally { deny.mockRestore(); view.unmount(); }
});
