import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { render } from 'ink-testing-library';
import { App } from '../src/app.js';
import { getConfig, refreshConfig, setConfig } from '../src/state/store.js';
import { displayWidth } from '../src/lib/text.js';

const scratch = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'komado-ui-'));
  vi.stubEnv('KOMADO_HOME', dir);
  vi.stubEnv('CODEX_HOME', join(dir, 'codex'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(dir, 'claude'));
  vi.stubEnv('KOMADO_WT_SETTINGS', join(dir, 'wt.json'));
  // Both modes can run in Windows Terminal. Only the Companion invocation
  // supplies a listener. Don't let the developer's terminal choose a mode.
  vi.stubEnv('WT_SESSION', 'test-window');
  for (const key of ['KOMADO_NO_PIXEL', 'KOMADO_NO_SMOOTH', 'KOMADO_NO_MOUSE']) vi.stubEnv(key, undefined);
  return dir;
});

let view;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const frame = () => view.lastFrame();
async function see(text) {
  await vi.waitFor(() => expect(frame()).toContain(text), { interval: 10, timeout: 1500 });
  await sleep(30); // Ink attaches input listeners in its passive effects.
}
async function press(...keys) {
  for (const key of keys) {
    view.stdin.write(key);
    await sleep(35);
  }
}
function open(name, params = {}, props = {}) {
  view = render(<App initialRoute={{ name, params }} {...props} />);
}
function listener() {
  const subscribers = new Set();
  let snapshot = { alerts: [], badge: '' };
  return {
    subscribe: fn => { subscribers.add(fn); return () => subscribers.delete(fn); },
    getSnapshot: () => snapshot,
    update: next => { snapshot = next; for (const fn of subscribers) fn(); },
    acknowledge: vi.fn(),
  };
}
async function resize(cols, rows) {
  for (const [key, value] of Object.entries({ columns: cols, rows })) {
    Object.defineProperty(view.stdout, key, { value, configurable: true });
  }
  view.stdout.emit('resize');
  await sleep(55);
}
function bounded(cols, rows) {
  const lines = frame().split('\n');
  expect(lines.length).toBeLessThan(rows);
  expect(Math.max(...lines.map(displayWidth))).toBeLessThanOrEqual(cols);
}
beforeEach(() => {
  setConfig({ shortcuts: {}, clickToAdvance: true, desktopNotifications: true, companionTerminal: 'manual',
    agentBadge: true, notifyDone: true, notifyInput: true, companionEventsSince: undefined,
    renderer: 'auto', language: 'en', defaultFit: false, pageCacheMB: 512,
    companionAgents: ['codex'], companionManaged: [], companionWidth: 60, companionShortcut: 'ctrl+alt+k',
    localLibraryPaths: [] });
});
afterEach(() => view.unmount());
afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(scratch, { recursive: true, force: true });
});

it('offers a skippable first run and reopens a guide without moving the underlying menu', async () => {
  view = render(<App firstRun />);
  await see('Welcome to Komado');
  await press('\r');
  await see('Read at your pace');
  await press('\x1b');
  await see('Search MangaDex');
  expect(getConfig().guideSeen).toBe(true);
  await press('j', '?');
  await see('Keyboard shortcuts');
  await press('j', '?');
  await see('› Popular on MangaDex');
  await press('G', 'k', '\r');
  await see('Find a manga');
});

it('isolates capture from navigation, rejects conflicts and updates help, menus and saved config', async () => {
  open('shortcuts');
  await see('Keyboard shortcuts');
  await press('j', 'j', 'j', '\r');
  await see('1 primary');
  await press('1', 'q');
  await see('assigned to Quit');
  await press('!');
  await see('Saved How to use Komado');
  expect(getConfig().shortcuts.help).toEqual(['!']);
  const disk = JSON.parse(fs.readFileSync(path.join(scratch, 'config.json'), 'utf8'));
  expect(disk.shortcuts.help).toEqual(['!']);
  await press('\x1b');
  await see('! help');
  await press('!');
  await see('Keyboard shortcuts');
  await press('!');
  await see('Search MangaDex');
});

it('keeps remapped menu actions out of search input and supports list alternatives', async () => {
  setConfig({ shortcuts: { select: ['v'], down: ['x', 'X'], back: ['z'] } });
  view = render(<App />);
  await see('v select');
  await press('v');
  await see('type a title');
  await press('v', '?', 'z', 'q');
  await see('v?zq');
  await press('\x1b');
  await see('Search MangaDex');
  await press('X');
  await see('› Popular on MangaDex');
});

it('edits only the selected shortcut slot and rechecks conflicts against other windows', async () => {
  open('shortcuts');
  await see('Keyboard shortcuts');
  await press('j', 'j', 'j', '\r', '2');
  const file = path.join(scratch, 'config.json');
  const external = primary => fs.writeFileSync(file, JSON.stringify({
    ...getConfig(), shortcuts: { help: [primary], quit: ['x'] },
  }));
  external('!');
  await press('x');
  await see('assigned to Quit');
  expect(JSON.parse(fs.readFileSync(file)).shortcuts.help).toEqual(['!']);
  external('z');
  await press('%');
  await see('Saved How to use Komado');
  expect(getConfig().shortcuts).toEqual({ help: ['z', '%'], quit: ['x'] });
});

it('applies and cancels reading settings independently of navigation', async () => {
  open('settings', {}, { monitor: listener() });
  await see('Keyboard shortcuts');
  await press('\r');
  await see('Click to advance');
  await press('\r');
  expect(getConfig().clickToAdvance).toBe(false);
  await press('\x1b', 'j', '\r');
  await see('Desktop notifications');
  await press('j', 'j', '\r');
  expect(getConfig().desktopNotifications).toBe(false);
});

it.each(['Standalone', 'Companion'])('keeps %s usable in a narrow split and restores parent focus after resize', async mode => {
  const monitor = mode === 'Companion' ? listener() : null;
  const file = path.join(scratch, 'config.json');
  const before = fs.readFileSync(file);
  open('settings', {}, { version: '1.2.3', monitor, onViewer: vi.fn(), caps: { sixel: true, chafa: true } });
  await see('Settings / ' + mode);
  expect(frame().includes('Notifications')).toBe(!!monitor);
  expect(frame()).not.toMatch(/Uninstall|Clear page cache/);
  await resize(32, 8);
  await see('v1.2.3');
  expect(frame()).toContain('Sixel · width');
  expect(frame()).toContain('Esc back');
  bounded(32, 8);
  const second = monitor ? '› Notifications' : '› Library';
  await press('j');
  await see(second);
  expect(frame()).toContain(monitor ? 'badge+desktop' : '0 folders');
  await resize(9, 4);
  await see('Resize');
  await resize(32, 8);
  await see(second);
  await press('\r');
  await see(monitor ? 'Agent alerts' : 'Add library path');
  bounded(32, 8);
  await press('\x1b');
  await see(second);
  await press('G', '\r', 'G');
  await see('› Uninstall komado');
  bounded(32, 8);
  await press('\r');
  await see('Deletes history and login.');
  expect(frame()).toContain('Erase all data? Type uninstall');
  bounded(32, 8);
  await press('\x1b');
  await see('› Uninstall komado');
  await press('\x1b');
  await see('› Advanced');
  expect(fs.readFileSync(file)).toEqual(before);
});

it('keeps setup optional in standalone and shares saved choices with the next Companion session', async () => {
  const managed = [{ name: 'windows-terminal', entry: 'unchanged' }];
  const shortcuts = { back: ['z'], select: ['v'] };
  setConfig({ companionTerminal: 'windows-terminal', companionManaged: managed, companionShortcut: 'ctrl+alt+j',
    shortcuts, companionWidth: 47, localLibraryPaths: [scratch], extraPreference: { retain: true } });
  open('settings', {}, { caps: { chafa: true } });
  await see('Settings / Standalone');
  expect(frame()).toMatch(/Companion setup\s+ctrl\+alt\+j/);
  expect(frame()).toMatch(/Library\s+1 folder/);
  await press('v', 'j', 'j', 'v');
  await see('whole page');
  await press('z', 'G', 'k', 'k');
  await see('New splits start at 47%');
  await press('v');
  await see('Review to save');
  await press('j', 'j', 'v', '\x7f', '\x7f', '65', '\r');
  await see('65%');
  await press('z');
  await see('› Companion setup');
  await press('G', 'v', 'G', 'k', 'v');
  await see('For Companion sessions');
  expect(frame()).not.toContain('pending');
  await press('j', 'v');
  await see('Desktop notifications');
  view.unmount();
  const disk = JSON.parse(fs.readFileSync(path.join(scratch, 'config.json'), 'utf8'));
  expect(disk).toMatchObject({ defaultFit: true, desktopNotifications: false, companionWidth: 47,
    companionManaged: managed, shortcuts, localLibraryPaths: [scratch], extraPreference: { retain: true } });
  open('settings', {}, { monitor: listener(), caps: { chafa: true } });
  await see('Settings / Companion');
  expect(frame()).toContain('Chafa · page');
  expect(frame()).toMatch(/Notifications\s+badge\s*\n/);
  await press('j', 'v');
  await see('Notifications / listening');
  expect(frame()).toMatch(/Desktop notifications\s+off/);
});

it('shows listener problems, live alerts and externally changed preferences without sending notifications', async () => {
  const monitor = listener();
  const file = path.join(scratch, 'config.json');
  const external = changes => {
    fs.writeFileSync(file, JSON.stringify({ ...getConfig(), ...changes }));
    refreshConfig(); // Same store update as the Companion polling loop.
  };
  monitor.update({ unavailable: true });
  open('settings', {}, { monitor });
  await see('cache error');
  await press('j', '\r');
  await see('Cannot listen');
  monitor.update({ alerts: [], badge: '' });
  await see('0 pending');
  external({ companionAgents: [] });
  await see('no agents');
  external({ companionAgents: null, companionEventsSince: null });
  expect(frame()).not.toContain('listening');
  external({ companionEventsSince: undefined, desktopNotifications: false });
  await see('Notifications / listening');
  expect(frame()).toMatch(/Desktop notifications\s+off/);
  monitor.update({ alerts: ['Codex #0001 done'], badge: 'Codex #0001 done' });
  await see('1 pending');
  await press('\r');
  await see('Codex #0001 done');
  await press('\x1b');
  await see('Notifications / listening');
  expect(monitor.acknowledge).toHaveBeenCalledOnce();
  await press('j', 'j', '\r');
  expect(JSON.parse(fs.readFileSync(file, 'utf8')).desktopNotifications).toBe(true);
});

it('refreshes library shortcuts without redirecting removal to a reordered folder', async () => {
  const first = path.join(scratch, 'first');
  const second = path.join(scratch, 'second');
  for (const folder of [first, second]) fs.mkdirSync(folder, { recursive: true });
  setConfig({ localLibraryPaths: [first, second] });
  open('settings', { section: 'library' }, { monitor: listener() });
  await see('Add library path');
  await press('j');
  const shortcuts = { down: ['d'], removePath: ['x'] };
  fs.writeFileSync(path.join(scratch, 'config.json'), JSON.stringify({
    ...getConfig(), shortcuts, localLibraryPaths: [second, first],
  }));
  refreshConfig();
  await see('d move');
  await press('d');
  expect(getConfig().localLibraryPaths).toEqual([second, first]);
  await see('x remove');
  await press('x');
  expect(getConfig().localLibraryPaths).toEqual([first]);
});

it('shows only actionable controls for the selected reader and keeps the other defaults under Advanced', async () => {
  const caps = { chafa: true, sixel: true };
  open('settings', {}, { caps, onViewer: vi.fn() });
  await see('Sixel · width');
  await press('\r');
  await see('Smooth scrolling');
  expect(frame()).not.toContain('Cell renderer');
  await press('\x1b', 'G', '\r');
  await see('Cell renderer');
  await press('\r');
  expect(getConfig().renderer).toBe('halfblock');
  await press('\x1b');
  await see('Sixel · width');
  view.unmount();
  open('settings', { section: 'reading' }, { caps: { ...caps, kitty: true }, onViewer: vi.fn() });
  await see('Reading / Kitty');
  expect(frame()).not.toMatch(/Smooth scrolling|Cell renderer/);
  view.unmount();
  open('settings', { section: 'reading' }, { caps });
  await see('Reading / Half-block');
  expect(frame()).toMatch(/Cell renderer\s+halfblock/);
  expect(frame()).not.toContain('Smooth scrolling');
  await press('G', 'k', '\r');
  await see('Reading / Chafa');
  expect(getConfig().renderer).toBe('chafa');
});

it('respects a disabled pixel viewer and mouse without overwriting saved choices', async () => {
  vi.stubEnv('KOMADO_NO_MOUSE', '1');
  vi.stubEnv('KOMADO_NO_PIXEL', '1');
  try {
    open('settings', {}, { caps: { chafa: true, sixel: true }, onViewer: vi.fn() });
    await see('Mouse disabled');
    expect(frame()).toContain('Chafa · width');
    await press('\r');
    await see('Cell renderer');
    expect(frame()).not.toMatch(/Click to advance|Mouse wheel|Smooth scrolling/);
    await press('\x1b', 'G', '\r', 'j');
    await see('KOMADO_NO_MOUSE=1');
    expect(getConfig().clickToAdvance).toBe(true);
  } finally {
    vi.stubEnv('KOMADO_NO_PIXEL', undefined);
    vi.stubEnv('KOMADO_NO_MOUSE', undefined);
  }
});

it('shows the actual fallback and distinguishes rating and cache choices in a short standalone pane', async () => {
  setConfig({ renderer: 'chafa', pageCacheMB: 2048, contentRating: ['safe', 'suggestive'] });
  open('settings', {}, { onViewer: vi.fn(), caps: { sixel: true, chafa: false } });
  await see('Half-block · width');
  await resize(32, 8);
  await press('j', 'j', '\r', 'G');
  await see('≤ suggestive');
  await press('\r');
  await see('≤ erotica');
  bounded(32, 8);
  await press('\x1b', 'j');
  await see('2048 MB');
  await press('\r');
  await see('Page cache limit');
  await press('\r');
  await see('0.0 MB used');
  expect(frame()).toMatch(/Page cache limit\s+off/);
  bounded(32, 8);
  await press('\x1b');
  await see('› Storage');
  expect(frame()).toMatch(/Storage\s+off/);
  expect(getConfig()).toMatchObject({ renderer: 'chafa', pageCacheMB: 0, contentRating: ['safe', 'suggestive', 'erotica'] });
});

it('hides split-only fields for manual launch, then restores the saved width when a terminal is chosen', async () => {
  open('settings', { section: 'companion' });
  await see('manual');
  expect(frame()).not.toMatch(/Launch shortcut|Starting width/);
  await press('\r');
  await see('Launch shortcut');
  expect(frame()).toMatch(/Starting width\s+60%/);
  await press('j', 'j');
  await see('New splits only');
  expect(getConfig().companionTerminal).toBe('manual');
});

it('keeps the Companion editor open for a split arrow and closes on a standalone Escape', async () => {
  setConfig({ companionTerminal: 'windows-terminal' });
  open('settings', { section: 'companion' });
  await see('Starting width');
  await press('j', 'j', '\r');
  await see('20–80');
  view.stdin.write('\x1b');
  view.stdin.write('[D');
  await press('\x7f', '5', '\r');
  await see('50%');
  await press('\r');
  await see('20–80');
  await press('\x1b');
  await see('50%');
  expect(getConfig().companionWidth).toBe(60);
});

it('stages Companion preferences, requires explicit confirmation and keeps the agent file private', async () => {
  const terminal = path.join(scratch, 'wt.json');
  fs.writeFileSync(terminal, '{}');
  setConfig({ companionTerminal: 'windows-terminal' });
  open('settings', { section: 'companion' });
  const hooks = path.join(scratch, 'codex', 'hooks.json');
  await see('Starting width');
  await press('j', 'j', '\r', '\x7f', '\x7f', '50', '\r');
  await see('50%');
  await press('G', 'k', '\r');
  await see('Review changes');
  expect(fs.existsSync(hooks)).toBe(false);
  expect(fs.readFileSync(terminal, 'utf8')).toBe('{}');
  await press('\x1b');
  await see('Starting width');
  expect(getConfig().companionWidth).toBe(60);
  await press('G', 'k', '\r');
  await see('Review changes');
  await press('\x1b[6~', '\x19'); // Ctrl+Y must not confirm a setup.
  expect(fs.existsSync(hooks)).toBe(false);
  await press('y');
  await see('Companion configured');
  expect(getConfig().companionWidth).toBe(50);
  expect(JSON.parse(fs.readFileSync(terminal, 'utf8')).actions[0].command.size).toBe(0.5);
  expect(fs.readFileSync(hooks, 'utf8')).toContain('companion hook codex');
  await press('\r', 'G', '\r');
  await see('Remove Komado shortcuts');
  await press('\x1b[6~', 'y');
  await see('Komado integrations removed');
  await press('\r');
  await see('Codex');
  expect(frame()).toMatch(/Codex\s+selected/);
  expect(fs.existsSync(hooks)).toBe(false);
});

it('picks named keys and restores in-app bindings without changing the terminal shortcut', async () => {
  setConfig({ companionTerminal: 'auto', companionManaged: [{ name: 'tmux' }] });
  open('shortcuts');
  await see('prefix+K');
  await press('j', '\r', '2', '\x7f');
  await see('Up/Down to choose');
  await press('\x1b[B', '\x1b[B', '\r');
  await see('Saved Back');
  expect(getConfig().shortcuts.back).toEqual(['Esc', 'Tab']);
  await press('G', '\r');
  await see('Reset shortcuts?');
  await press('\r');
  await see('In-app shortcuts restored');
  expect(getConfig().shortcuts).toEqual({});
  expect(getConfig().companionManaged).toEqual([{ name: 'tmux' }]);
});

it('keeps integrations saved by a separate setup process while the reader is open', async () => {
  open('settings', { section: 'reading' });
  await see('Click to advance');
  const file = path.join(scratch, 'config.json');
  const companionManaged = [{ name: 'kitty', entry: 'other window' }];
  fs.writeFileSync(file, JSON.stringify({ ...getConfig(), companionManaged }));
  await press('\r');
  const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
  expect(disk.clickToAdvance).toBe(false);
  expect(disk.companionManaged).toEqual(companionManaged);
});

it('returns to the chosen Settings row and then the Home row by identity', async () => {
  view = render(<App />);
  await see('Search MangaDex');
  await press('G', 'k', 'k', '\r');
  await see('Keyboard shortcuts');
  await press('j', 'j', '\r');
  await see('Log in to MangaDex');
  await press('\x1b');
  await see('› MangaDex');
  await press('\x1b');
  await see('› Settings');
});

it('removes the Move up override when its alternate is restored to k', async () => {
  open('shortcuts');
  await see('Open Companion');
  await press('j', 'j', 'j', 'j', 'j', '\r', '2', 'u');
  expect(getConfig().shortcuts.up).toEqual(['Up', 'u']);
  await press('\r', '2', 'k');
  await see('Saved Move up');
  expect(getConfig().shortcuts).not.toHaveProperty('up');
  expect(JSON.parse(fs.readFileSync(path.join(scratch, 'config.json'), 'utf8')).shortcuts).toEqual({});
});
