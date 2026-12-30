import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'jsonc-parser';
import { windowsCommand, launchSettings } from '../src/companion/integrations.js';

let home, setup, wt, codex, claude;
const read = file => fs.readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));
function write(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
}

beforeEach(async () => {
  vi.resetModules();
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'komado-companion-test-'));
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  wt = path.join(home, 'terminal', 'settings.json');
  codex = path.join(home, '.codex', 'hooks.json');
  claude = path.join(home, '.claude', 'settings.json');
  for (const [key, value] of Object.entries({
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'),
    KOMADO_HOME: path.join(home, '.komado'), KOMADO_WT_SETTINGS: wt,
    CODEX_HOME: path.dirname(codex), CLAUDE_CONFIG_DIR: path.dirname(claude),
    KITTY_CONFIG_DIRECTORY: path.join(home, '.config', 'kitty'),
    WEZTERM_CONFIG_FILE: path.join(home, '.wezterm.lua'), WSL_DISTRO_NAME: 'Linux-Test',
  })) vi.stubEnv(key, value);
  setup = await import('../src/companion/setup.js');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(home, { force: true, recursive: true });
});

it('previews, installs once, updates and removes a split and filtered hooks without losing other settings', () => {
  const original = '\ufeff{\r\n// keep this\r\n"actions": [{"id":"Custom.X","command":"paste"}],\r\n"keybindings": [],\r\n}\r\n';
  write(wt, original);
  const other = { hooks: [{ type: 'command', command: 'my-tool' }] };
  write(codex, { hooks: { Stop: [other] } });
  const opts = { terminal: 'windows-terminal', agents: ['codex', 'claude'] };
  const preview = setup.setupPreview(opts);
  expect(preview.blocked).toBe(false);
  expect(read(wt)).toBe(original);
  expect(fs.existsSync(claude)).toBe(false);
  preview.apply();
  expect(setup.hasIntegrations()).toBe(true);
  const settings = () => parse(read(wt).slice(1));
  const command = settings().actions[1].command;
  expect(command).toMatchObject({ action: 'splitPane', split: 'right', size: 0.6 });
  if (process.platform !== 'win32') expect(command.commandline).toMatch(/^wsl\.exe --distribution Linux-Test --exec /);
  expect(settings().keybindings[0].keys).toBe('ctrl+alt+k');
  expect(json(codex).hooks.Stop[0]).toEqual(other);
  expect(json(codex).hooks.Stop[1].hooks[0].command).toMatch(/cli\.js' companion hook codex$/);
  expect(json(codex).hooks.Notification).toBeUndefined();
  expect(json(codex).hooks.Interrupt).toHaveLength(1);
  const hooks = json(claude).hooks;
  expect(new RegExp(hooks.Notification[0].matcher).test('idle_prompt')).toBe(false);
  expect(new RegExp(hooks.PreToolUse[0].matcher).test('AskUserQuestion')).toBe(true);
  expect(new RegExp(hooks.PreToolUse[0].matcher).test('Bash')).toBe(false);
  expect(setup.setupPreview().changed).toBe(false);
  setup.setupPreview().apply();
  const backups = fs.readdirSync(path.dirname(wt)).filter(s => s.includes('.before-'));
  expect(backups).toHaveLength(1);
  expect(read(path.join(path.dirname(wt), backups[0]))).toBe(original);
  setup.setupPreview({ width: 46, shortcut: 'ctrl+shift+m', agents: ['codex'] }).apply();
  expect(settings().actions[1].command.size).toBe(0.46);
  expect(settings().keybindings).toHaveLength(1);
  expect(settings().keybindings[0].keys).toBe('ctrl+shift+m');
  expect(fs.existsSync(claude)).toBe(false);
  const later = json(codex);
  later.hooks.Stop.push({ hooks: [{ type: 'command', command: 'user-added' }] });
  write(codex, later);
  setup.removalPreview().apply();
  expect(read(wt)).toContain('// keep this');
  expect(settings().actions).toEqual([{ id: 'Custom.X', command: 'paste' }]);
  expect(settings().keybindings).toEqual([]);
  expect(json(codex).hooks.Stop).toEqual([other, later.hooks.Stop[2]]);
  expect(Object.keys(json(codex).hooks)).toEqual(['Stop']);
  expect(read(codex)).not.toContain('companion hook');
  expect(setup.hasIntegrations()).toBe(false);
  expect(setup.removalPreview().changed).toBe(false);
});

it('keeps WSL options literal and quotes executable paths containing spaces after --exec', () => {
  expect(windowsCommand(['/usr/bin/node', '/opt/komado/cli.js', 'companion'], 'Ubuntu'))
    .toBe('wsl.exe --distribution Ubuntu --exec /usr/bin/node /opt/komado/cli.js companion');
  expect(windowsCommand(['/my node/bin/node', '/my app/cli.js', 'companion'], 'Ubuntu-24.04'))
    .toBe('wsl.exe --distribution Ubuntu-24.04 --exec "/my node/bin/node" "/my app/cli.js" companion');
  expect(windowsCommand(['C:\\Program Files\\node.exe', 'C:\\cli.js', 'companion'], null))
    .toBe('"C:\\Program Files\\node.exe" "C:\\cli.js" "companion"');
  for (const bad of ['Two Words', 'Ubuntu --exec', 'name"', 'name%', 'line\nbreak']) {
    expect(() => windowsCommand(['/usr/bin/node'], bad)).toThrow(/manual split/);
  }
});

it.skipIf(process.platform === 'win32')('repairs an installed all-quoted WSL shortcut without duplicating it or changing hooks', async () => {
  const unrelated = { id: 'Custom.Paste', command: 'paste' };
  write(wt, { actions: [unrelated], keybindings: [] });
  setup.setupPreview({ terminal: 'windows-terminal', agents: ['codex'], width: 55, shortcut: 'alt+ctrl+m' }).apply();
  const originalHooks = read(codex);
  const config = path.join(home, '.komado', 'config.json');
  const settings = json(config);
  const terminal = json(wt);
  const correct = terminal.actions[1].command.commandline;
  const old = '"wsl.exe" "--distribution" "Linux-Test" "--exec" "/usr/bin/node" "/old/cli.js" "companion"';
  settings.companionManaged.find(m => m.name === 'windows-terminal').entry.actions[0].command.commandline = old;
  terminal.actions[1].command.commandline = old;
  write(config, settings);
  write(wt, terminal);
  vi.resetModules();
  const { setupPreview } = await import('../src/companion/setup.js');
  setupPreview().apply();
  expect(json(wt).actions).toEqual([unrelated, expect.objectContaining({
    command: { action: 'splitPane', split: 'right', size: 0.55, commandline: correct },
  })]);
  expect(json(wt).keybindings).toEqual([{ id: 'User.KomadoCompanion', keys: 'ctrl+alt+m' }]);
  expect(read(codex)).toBe(originalHooks);
  expect(setupPreview().changed).toBe(false);
});

it('never overwrites a conflicting shortcut, linked file, edited block, or broken hook setup', () => {
  const opts = { terminal: 'windows-terminal', agents: ['codex'] };
  write(wt, { keybindings: [{ keys: 'alt+ctrl+k', id: 'My.Key' }] });
  const preview = setup.setupPreview(opts);
  expect(preview.blocked).toBe(true);
  expect(preview.lines.join('\n')).toContain('Manual snippet');
  expect(() => preview.apply()).toThrow();
  expect(fs.existsSync(codex)).toBe(false);
  write(wt, {});
  write(codex, '{invalid}');
  expect(setup.setupPreview(opts).blocked).toBe(true);
  const tmux = path.join(home, '.tmux.conf');
  fs.linkSync(codex, tmux);
  expect(setup.setupPreview({ terminal: 'tmux', agents: [] }).blocked).toBe(true);
  fs.unlinkSync(tmux);
  setup.setupPreview({ terminal: 'tmux', agents: [] }).apply();
  write(tmux, read(tmux).replace('60%', '71%'));
  expect(setup.removalPreview().blocked).toBe(true);
  expect(read(tmux)).toContain('71%');
});

it('rejects a stale preview before writing any other settings', () => {
  const plan = setup.setupPreview({ terminal: 'manual', agents: ['codex', 'claude'] });
  write(claude, { other: true });
  expect(() => plan.apply()).toThrow(/changed/);
  expect(fs.existsSync(codex)).toBe(false);
  expect(json(claude)).toEqual({ other: true });
});

it.skipIf(process.platform === 'win32')('refuses to replace or unlink a read-only integration, even after preview', () => {
  const opts = { terminal: 'windows-terminal', agents: ['codex'] };
  write(wt, '{}');
  fs.chmodSync(wt, 0o444);
  const blocked = setup.setupPreview(opts);
  expect(blocked.blocked).toBe(true);
  expect(blocked.lines.join(' ')).toContain('read-only');
  expect(blocked.apply).toThrow();
  expect(read(wt)).toBe('{}');
  expect(fs.existsSync(codex)).toBe(false);
  fs.chmodSync(wt, 0o600);
  setup.setupPreview(opts).apply();
  const files = [wt, codex, path.join(home, '.komado', 'config.json')];
  const snapshot = () => files.map(file => [read(file), fs.readdirSync(path.dirname(file)).sort()]);
  const before = snapshot();
  const removal = setup.removalPreview();
  fs.chmodSync(codex, 0o444);
  expect(setup.setupPreview(opts).changed).toBe(false); // unchanged files need no write access
  expect(setup.removalPreview().blocked).toBe(true);
  expect(removal.apply).toThrow(/read-only/);
  expect(snapshot()).toEqual(before);
  fs.chmodSync(codex, 0o600);
  removal.apply();
  expect(fs.existsSync(codex)).toBe(false);
});

it('rolls back previous writes if a later atomic rename fails', () => {
  write(codex, '{}');
  const plan = setup.setupPreview({ terminal: 'manual', agents: ['codex', 'claude'] });
  const rename = fs.renameSync;
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (to === claude) throw Error('write failed');
    rename(from, to);
  });
  expect(() => plan.apply()).toThrow(/write failed/);
  expect(read(codex)).toBe('{}');
  expect(setup.hasIntegrations()).toBe(false);
});

it('switches between native shortcuts and manual mode, preserving surrounding edits', () => {
  const tmux = path.join(home, '.tmux.conf');
  const kitty = path.join(home, '.config', 'kitty', 'kitty.conf');
  const wez = path.join(home, '.wezterm.lua');
  write(tmux, 'set -g mouse on\n');
  setup.setupPreview({ terminal: 'tmux', agents: [], width: 55 }).apply();
  expect(read(tmux)).toContain('bind-key K split-window -h -l 55%');
  setup.setupPreview({ shortcut: 'prefix+J' }).apply();
  expect(read(tmux)).toContain('bind-key J');
  fs.appendFileSync(tmux, 'set -g status off\n');
  setup.setupPreview({ terminal: 'kitty', shortcut: 'ctrl+alt+j' }).apply();
  expect(read(tmux)).toBe('set -g mouse on\nset -g status off\n');
  expect(read(kitty)).toContain('map ctrl+alt+j combine : goto_layout splits : launch --location=vsplit --bias=55');
  const lua = 'local config = {}\nconfig.font_size = 13\nreturn config\n';
  write(wez, lua);
  setup.setupPreview({ terminal: 'wezterm' }).apply();
  expect(fs.existsSync(kitty)).toBe(false);
  expect(read(wez)).toContain('Percent = 55');
  expect(setup.setupPreview().changed).toBe(false);
  setup.setupPreview({ terminal: 'manual' }).apply();
  expect(read(wez)).toBe(lua);
  write(wez, 'return { keys = {} }');
  expect(setup.setupPreview({ terminal: 'wezterm' }).blocked).toBe(true);
});

it.each([
  ['bind-key -T prefix K display-message KEEP', 'prefix+K'],
  ['set -g status off ; bind -T prefix K display-message KEEP # note', 'prefix+K'],
  ['bind -r K display-message KEEP', 'prefix+K'],
  ['bind-key -rTprefix "K" display-message KEEP', 'prefix+K'],
  ['bind -N "existing command" -T root M-C-k display-message KEEP', 'ctrl+alt+k'],
  ['bind -rn C-M-k display-message KEEP', 'alt+ctrl+k'],
  ['bind -n ^j display-message KEEP', 'ctrl+j'],
  ['bind -T $table K display-message KEEP', 'prefix+K'],
])('stops before shadowing a tmux binding or guessing a dynamic table in %s', (first, shortcut) => {
  const tmux = path.join(home, '.tmux.conf');
  write(tmux, first + '\n');
  const plan = setup.setupPreview({ terminal: 'tmux', agents: ['codex'], shortcut });
  expect(plan.blocked).toBe(true);
  expect(() => plan.apply()).toThrow(/conflict/);
  expect(read(tmux)).toBe(first + '\n');
  expect(fs.existsSync(codex)).toBe(false);
});

it('keeps separate tmux tables and distinguishes the default prefix from an explicit shortcut', () => {
  const tmux = path.join(home, '.tmux.conf');
  const original = 'bind -T copy-mode-vi K send -X cursor-up\nbind -n K display-message KEEP\n';
  write(tmux, original);
  const options = { terminal: 'tmux', agents: [] };
  setup.setupPreview(options).apply();
  expect(read(tmux)).toContain('bind-key K split-window');
  const custom = setup.setupPreview({ shortcut: 'ctrl+alt+k' });
  expect(custom.lines.join(' ')).toContain('tmux unbind-key -T prefix K');
  expect(custom.apply()).toContain('tmux unbind-key -T prefix K');
  expect(read(tmux)).toContain('bind-key -n C-M-k split-window');
  expect(setup.setupPreview({ shortcut: 'ALT+Ctrl+K' }).changed).toBe(false);
  expect(setup.setupPreview().changed).toBe(false);
  expect(launchSettings(json(path.join(home, '.komado', 'config.json'))).shortcut).toBe('ctrl+alt+k');
  expect(setup.setupPreview({ width: 65 }).lines.join(' ')).not.toContain('unbind-key');
  const remove = setup.removalPreview();
  expect(remove.apply()).toContain('tmux unbind-key -T root C-M-k');
  expect(read(tmux)).toBe(original);
});

it('validates manual shortcuts, refuses lost modifiers and handles a saved tmux prefix on other terminals', () => {
  expect(() => setup.setupPreview({ terminal: 'manual', shortcut: 'xyz' })).toThrow(/shortcut/);
  expect(() => setup.setupPreview({ terminal: 'tmux', shortcut: 'alt+shift+7' })).toThrow(/Shift/);
  expect(fs.existsSync(path.join(home, '.komado', 'config.json'))).toBe(false);
  setup.setupPreview({ terminal: 'tmux', agents: [], shortcut: 'prefix+J' }).apply();
  const switchToKitty = setup.setupPreview({ terminal: 'kitty' });
  expect(switchToKitty.apply()).toContain('tmux unbind-key -T prefix J');
  expect(read(path.join(home, '.config', 'kitty', 'kitty.conf'))).toContain('map ctrl+alt+k ');
  expect(setup.setupPreview().changed).toBe(false);
  expect(() => setup.setupPreview({ terminal: 'kitty', shortcut: 'prefix+J' })).toThrow(/shortcut/);
});

it('keeps CLI doctor and dry-run read-only and requires valid options', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const args = ['--terminal', 'manual', '--agents', 'codex'];
  await expect(setup.runSetupCommand(['setpu', '--yes'])).rejects.toThrow(/Usage/);
  await setup.runSetupCommand(['doctor', ...args]);
  await setup.runSetupCommand(['setup', ...args, '--dry-run', '--yes']);
  expect(fs.existsSync(codex)).toBe(false);
  expect(() => setup.setupPreview({ width: 96 })).toThrow(/Width/);
  expect(() => setup.setupPreview({ terminal: 'kitty', shortcut: 'K\nexec x' })).toThrow(/shortcut/);
  await setup.runSetupCommand(['setup', ...args, '--yes']);
  expect(fs.existsSync(codex)).toBe(true);
  await expect(setup.runSetupCommand(['remove', '--agents', 'claude', '--yes'])).rejects.toThrow(/all managed/);
  await setup.runSetupCommand(['remove', '--yes']);
  expect(fs.existsSync(codex)).toBe(false);
});

it('checks actual saved integrations, CLI availability and file drift without exposing commands or writing', async () => {
  vi.stubEnv('PATH', home);
  for (const name of ['codex', 'claude']) {
    const file = path.join(home, name + (process.platform === 'win32' ? '.cmd' : ''));
    fs.writeFileSync(file, 'never execute', { mode: 0o700 });
  }
  write(wt, { actions: [{ id: 'unrelated', command: 'paste' }] });
  setup.setupPreview({ terminal: 'windows-terminal', agents: ['codex', 'claude'] }).apply();
  const files = [wt, codex, claude, path.join(home, '.komado', 'config.json')];
  const snapshot = () => files.map(file => [read(file), fs.statSync(file).mtimeMs]);
  const original = snapshot();
  const healthy = setup.companionDiagnostics();
  expect(healthy.failed).toBe(false);
  const details = healthy.lines.join('\n');
  expect(details).toMatch(/windows-terminal shortcut +file and entries verified/);
  expect(details).toMatch(/Codex hooks +file and entries verified/);
  expect(details).toMatch(/Claude Code CLI +on PATH/);
  expect(details).toMatch(/sessions and hook trust are unknown/);
  expect(details).toContain('No recent Companion listener');
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  await setup.runSetupCommand(['doctor']);
  expect(output).toHaveBeenCalledWith(details);
  expect(snapshot()).toEqual(original);
  const mailbox = path.join(home, '.komado', 'cache', 'companion-fake77');
  fs.mkdirSync(mailbox, { recursive: true, mode: 0o700 });
  const pulse = path.join(mailbox, 'active');
  write(pulse, '');
  expect(setup.companionDiagnostics().lines).toContain('Recent Companion listener detected');
  fs.utimesSync(pulse, new Date(0), new Date(0));
  const change = json(codex);
  change.hooks.Stop[0].hooks[0].command = 'private-string';
  write(codex, change);
  write(claude, { ...json(claude), disableAllHooks: true });
  fs.unlinkSync(wt);
  vi.stubEnv('PATH', '');
  const broken = setup.companionDiagnostics();
  expect(broken.failed).toBe(true);
  const issues = broken.lines.join('\n');
  expect(issues).toContain('No recent Companion listener');
  expect(issues).toMatch(/windows-terminal shortcut +settings file missing/);
  expect(issues).toMatch(/Codex hooks +entry missing or changed/);
  expect(issues).toMatch(/Claude Code hooks +hooks disabled/);
  expect(issues).toMatch(/Codex CLI +missing from this PATH/);
  expect(issues).not.toContain(home);
  expect(issues).not.toMatch(/private-string|companion hook|Setup preview/);
  expect(fs.existsSync(wt)).toBe(false);
  expect(json(codex)).toEqual(change);
  expect(fs.existsSync(pulse)).toBe(true); // checking must not prune stale mailboxes
});

it('distinguishes unrelated tmux edits from a missing shortcut and notices a changed installation', () => {
  setup.setupPreview({ terminal: 'tmux', agents: [] }).apply();
  const tmux = path.join(home, '.tmux.conf');
  fs.appendFileSync(tmux, 'set -g status off\n');
  expect(setup.companionDiagnostics().failed).toBe(false);
  const prefs = path.join(home, '.komado', 'config.json');
  const saved = json(prefs);
  saved.companionManaged[0].entry = saved.companionManaged[0].entry.replace('cli.js', 'old.js');
  write(prefs, saved);
  write(tmux, read(tmux).replace('cli.js', 'old.js'));
  expect(setup.companionDiagnostics().lines.join(' ')).toContain('saved command differs');
  write(tmux, 'set -g status off\n');
  expect(setup.companionDiagnostics().lines.join(' ')).toContain('entry missing or changed');
});

it('keeps a generated file after later user edits and restores a preexisting empty list', () => {
  write(codex, { hooks: { Stop: [] }, description: 'keep' });
  setup.setupPreview({ terminal: 'manual', agents: ['codex', 'claude'] }).apply();
  write(claude, { ...json(claude), model: 'user-choice' });
  setup.removalPreview().apply();
  expect(json(codex)).toEqual({ hooks: { Stop: [] }, description: 'keep' });
  expect(json(claude)).toEqual({ model: 'user-choice' });
});
