import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { notificationCommand } from '../src/companion/notify.js';

// Run the real hook, filesystem exchange, timer and notification selection.
// Only the final OS call is stubbed, including for the explicit test action.
const execFile = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ execFile }));

let home, cache, monitor, store, readers;
function open() {
  const reader = monitor.createMonitor();
  readers.push(reader);
  return reader;
}
function emit(provider, name, fields = {}) {
  const payload = Buffer.from(JSON.stringify({ session_id: 'example-session', hook_event_name: name, ...fields }));
  return monitor.runHook(provider, Readable.from([payload.subarray(0, 7), payload.subarray(7)]));
}
const tick = () => vi.advanceTimersByTime(400);

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'komado-alerts-'));
  vi.stubEnv('KOMADO_HOME', home);
  vi.stubEnv('CODEX_HOME', path.join(home, 'codex'));
  const config = await import('../src/config.js');
  config.ensureDirs();
  cache = config.paths.cacheDir;
  store = await import('../src/state/store.js');
  monitor = await import('../src/companion/monitor.js');
  readers = [];
  execFile.mockReset().mockImplementation((bin, args, options, done) => done(null));
});
afterEach(() => {
  for (const reader of readers) reader.close();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

describe('companion monitor', () => {
  const workFiles = () => {
    const dir = path.join(cache, '.komado-working');
    return fs.existsSync(dir) ? fs.readdirSync(dir).map(name => path.join(dir, name)) : [];
  };

  it('leaves manual hooks alone when there was never a managed setup', async () => {
    const { removalPreview } = await import('../src/companion/setup.js');
    const reader = open();
    await emit('codex', 'UserPromptSubmit');
    tick();
    const manual = removalPreview();
    expect(manual.changed).toBe(false);
    manual.apply();
    expect(fs.existsSync(path.join(home, 'config.json'))).toBe(false);
    reader.close();
    expect(open().getSnapshot().tone).toBe('working');
  });

  it('prunes disconnected work only after a successful removal, even with no listeners', async () => {
    const { removalPreview, setupPreview } = await import('../src/companion/setup.js');
    setupPreview({ terminal: 'manual', agents: ['codex'] }).apply();
    const first = open();
    await emit('codex', 'UserPromptSubmit');
    tick();
    first.close();
    const removal = removalPreview();
    const rename = fs.renameSync;
    const fail = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === path.join(home, 'config.json')) throw Error('disk full');
      return rename(from, to);
    });
    try { expect(removal.apply).toThrow(/disk full/); }
    finally { fail.mockRestore(); }
    expect(fs.existsSync(path.join(home, 'codex', 'hooks.json'))).toBe(true);
    expect(workFiles()).toHaveLength(1);
    const afterFailure = open();
    expect(afterFailure.getSnapshot().tone).toBe('working');
    afterFailure.close();
    removal.apply();
    expect(workFiles()).toEqual([]);
    const next = open();
    expect(next.getSnapshot().tone).toBe('idle');
    await emit('codex', 'PermissionRequest'); // an agent may still hold the old hook
    tick();
    expect(next.getSnapshot().tone).toBe('idle');
    expect(execFile).not.toHaveBeenCalled();
  });

  it('drops queued and visible events across removal and immediate reconnection', async () => {
    const { removalPreview, setupPreview } = await import('../src/companion/setup.js');
    setupPreview({ terminal: 'manual', agents: ['codex'] }).apply();
    const reader = open();
    await emit('codex', 'UserPromptSubmit');
    tick();
    expect(reader.getSnapshot().tone).toBe('working');
    await emit('codex', 'PermissionRequest');
    removalPreview().apply();
    setupPreview().apply();
    expect(setupPreview().changed).toBe(false);
    expect(fs.existsSync(path.join(home, 'codex', 'hooks.json'))).toBe(true);
    tick();
    expect(reader.getSnapshot().tone).toBe('idle');
    expect(execFile).not.toHaveBeenCalled();
    await emit('codex', 'PermissionRequest');
    tick();
    expect(reader.getSnapshot().tone).toBe('attention');
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  it('restores an observed working badge immediately after reopening, without replaying alerts', async () => {
    const first = open();
    await emit('codex', 'UserPromptSubmit', { prompt: 'private content', session_id: 'secret' });
    tick();
    const status = first.getSnapshot();
    expect(status.badge).toMatch(/^Codex #[0-9a-f]{4} working$/);
    first.close();
    const [file] = workFiles();
    expect(path.basename(file)).toMatch(/^\d{13}-\d{20}-codex-[a-f0-9]{16}$/);
    expect(fs.readFileSync(file).length).toBe(0);
    if (process.platform !== 'win32') {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    }
    vi.advanceTimersByTime(15_000);
    const next = open();
    expect(next.getSnapshot()).toEqual(status);
    next.acknowledge();
    expect(next.getSnapshot().alerts).toEqual([]);
    expect(next.getSnapshot().tone).toBe('working');
    expect(execFile).not.toHaveBeenCalled();
    await emit('codex', 'Stop', { session_id: 'secret' });
    tick();
    expect(next.getSnapshot().tone).toBe('done');
    expect(execFile).toHaveBeenCalledTimes(1);
    next.close();
    expect(open().getSnapshot().tone).toBe('idle');
    expect(workFiles()).toEqual([]);
  });

  it.each([
    ['Stop', {}], ['Interrupt', {}], ['SessionEnd', {}], ['SessionStart', {}],
    ['PermissionRequest', {}], ['PreToolUse', { tool_name: 'AskUserQuestion' }],
    ['Notification', { notification_type: 'permission_prompt' }],
    ['UserPromptSubmit', {}],
  ])('clears old work on %s even with no reader and never starts tracking an offline turn', async (name, fields) => {
    const first = open();
    await emit('claude', 'UserPromptSubmit');
    tick();
    first.close();
    expect(workFiles()).toHaveLength(1);
    await emit('claude', name, fields);
    expect(workFiles()).toEqual([]);
    expect(open().getSnapshot().tone).toBe('idle');
    expect(execFile).not.toHaveBeenCalled();
  });

  it('does not recover an unobserved or cancelled prompt, even with a lingering lease', async () => {
    await emit('codex', 'UserPromptSubmit');
    expect(workFiles()).toEqual([]);
    const a = open();
    await emit('codex', 'UserPromptSubmit');
    a.close(); // no poll before shutdown
    const b = open();
    expect(b.getSnapshot().tone).toBe('idle');
    await emit('codex', 'UserPromptSubmit');
    await emit('codex', 'Interrupt');
    tick();
    expect(b.getSnapshot().tone).toBe('idle');
    expect(workFiles()).toEqual([]);
    expect(execFile).not.toHaveBeenCalled();
  });

  it('scopes recovery by provider and session and expires it without renewing on reopen', async () => {
    const a = open();
    await emit('codex', 'UserPromptSubmit');
    await emit('claude', 'UserPromptSubmit');
    await emit('claude', 'UserPromptSubmit', { session_id: 'other' });
    tick();
    a.close();
    await emit('claude', 'Stop', { session_id: 'other' });
    vi.advanceTimersByTime(5 * 60_000);
    const b = open();
    expect(b.getSnapshot().badge).toContain('+1');
    expect(workFiles()).toHaveLength(2);
    store.setConfig({ companionAgents: ['codex'] });
    tick();
    expect(b.getSnapshot().badge).toMatch(/^Codex #\w+ working$/);
    expect(workFiles()).toHaveLength(1);
    b.close();
    store.setConfig({ companionAgents: null });
    vi.advanceTimersByTime(11 * 60_000);
    await emit('claude', 'Stop'); // opportunistic sweep with no open viewer
    expect(workFiles()).toEqual([]);
    expect(open().getSnapshot().tone).toBe('idle');
    expect(execFile).not.toHaveBeenCalled();
  });

  it('never uses a linked recovery directory or recreates a deleted home for working events', async () => {
    if (process.platform !== 'win32') {
      const other = path.join(home, 'other');
      fs.mkdirSync(other, { mode: 0o700 });
      fs.symlinkSync(other, path.join(cache, '.komado-working'));
      const first = open();
      await emit('claude', 'UserPromptSubmit');
      tick();
      expect(first.getSnapshot().tone).toBe('working');
      first.close();
      expect(fs.readdirSync(other)).toEqual([]);
    }
    const next = open();
    expect(next.getSnapshot().tone).toBe('idle');
    store.disablePersistence();
    fs.rmSync(home, { recursive: true });
    await emit('claude', 'UserPromptSubmit');
    tick();
    next.close();
    expect(fs.existsSync(home)).toBe(false);
  });

  it('starts empty, uses private metadata only and never replays events on reopen', async () => {
    await emit('claude', 'Stop');
    expect(fs.readdirSync(cache)).toEqual([]);
    const reader = open();
    const { subscribe, getSnapshot, close } = reader;
    const before = getSnapshot();
    const fn = vi.fn();
    const unsubscribe = subscribe(fn);
    tick();
    expect(getSnapshot()).toBe(before);
    expect(before).toEqual({ badge: '', tone: 'idle', alerts: [] });
    await emit('codex', 'PermissionRequest', {
      session_id: 'private-session\x1b[2J', tool_use_id: 'private-tool', tool_input: { command: 'private command' },
    });
    expect(execFile).not.toHaveBeenCalled();
    const dir = path.join(cache, fs.readdirSync(cache)[0]);
    if (process.platform !== 'win32') expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    for (const name of fs.readdirSync(dir)) {
      expect(name).not.toContain('private');
      expect(fs.readFileSync(path.join(dir, name), 'utf8')).toBe('');
    }
    tick();
    expect(fn).toHaveBeenCalledTimes(1);
    expect(getSnapshot().badge).toMatch(/^Codex #[0-9a-f]{4} approve\?$/);
    expect(JSON.stringify(execFile.mock.calls)).not.toContain('private');
    expect(execFile).toHaveBeenCalledTimes(1);
    unsubscribe();
    await emit('codex', 'Stop');
    close();
    close();
    expect(execFile.mock.calls[0][2].signal.aborted).toBe(true);
    expect(fs.readdirSync(cache)).toEqual([]);
    const fresh = open();
    tick();
    expect(fresh.getSnapshot()).toEqual(before);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  it('keeps sessions separate and prioritizes requests over completions and active work', async () => {
    const { getSnapshot, acknowledge } = open();
    await emit('codex', 'UserPromptSubmit');
    await emit('codex', 'Stop', { session_id: 'different' });
    await emit('claude', 'PreToolUse', { tool_name: 'AskUserQuestion' });
    tick();
    expect(getSnapshot().tone).toBe('attention');
    expect(getSnapshot().badge).toMatch(/^Claude #\w+ input\? \+2$/);
    expect(getSnapshot().alerts).toEqual([expect.stringContaining('Claude'), expect.stringContaining('Codex')]);
    await emit('claude', 'SessionEnd');
    tick();
    expect(getSnapshot().tone).toBe('done');
    acknowledge();
    expect(getSnapshot().tone).toBe('working');
    expect(getSnapshot().alerts).toEqual([]);
    await emit('codex', 'Interrupt');
    tick();
    expect(getSnapshot().tone).toBe('idle');
    expect(execFile).toHaveBeenCalledTimes(2);
  });

  it('deduplicates repeated events across readers without swallowing separate approvals', async () => {
    const a = open();
    const b = open();
    await emit('claude', 'PermissionRequest', { tool_use_id: 'first' });
    await emit('claude', 'PermissionRequest', { tool_use_id: 'first' });
    tick();
    expect(a.getSnapshot()).toEqual(b.getSnapshot());
    expect(execFile).toHaveBeenCalledTimes(1);
    a.acknowledge();
    vi.advanceTimersByTime(6000);
    await emit('claude', 'Notification', { notification_type: 'permission_prompt' });
    tick();
    expect(a.getSnapshot().tone).toBe('idle');
    expect(b.getSnapshot().tone).toBe('attention');
    await emit('claude', 'PermissionRequest', { tool_use_id: 'second' });
    tick();
    expect(execFile).toHaveBeenCalledTimes(2);
    await emit('claude', 'Stop');
    await emit('claude', 'Stop');
    tick();
    expect(execFile).toHaveBeenCalledTimes(3);
  });

  it('checks the provider, tool and notification allowlists and ignores invalid stdin', async () => {
    const { getSnapshot } = open();
    await emit('other', 'Stop');
    await emit('claude', 'PreToolUse', { tool_name: 'Bash' });
    await emit('codex', 'Notification', { notification_type: 'permission_prompt' });
    await emit('claude', 'Notification', { notification_type: 'idle_prompt' });
    await emit('codex', 'Stop', { session_id: null });
    await monitor.runHook('codex', Readable.from(['{']));
    await monitor.runHook('codex', Readable.from([Buffer.alloc(4 * 1024 * 1024 + 1)]));
    tick();
    expect(getSnapshot().tone).toBe('idle');
    expect(execFile).not.toHaveBeenCalled();
    await emit('codex', 'PreToolUse', { tool_name: 'request_user_input' });
    await emit('codex', 'PreToolUse', { tool_name: 'request_user_input_async', session_id: 'another' });
    await emit('claude', 'Notification', { notification_type: 'elicitation_dialog' });
    tick();
    expect(getSnapshot().alerts).toHaveLength(3);
    expect(execFile).toHaveBeenCalledTimes(3);
  });

  it('applies agent, badge, desktop and category switches independently', async () => {
    store.setConfig({ companionAgents: ['claude'], agentBadge: false, desktopNotifications: false, notifyDone: false });
    const { getSnapshot } = open();
    await emit('codex', 'PermissionRequest');
    await emit('claude', 'PermissionRequest');
    tick();
    expect(getSnapshot().badge).toBe('');
    expect(getSnapshot().alerts).toHaveLength(1);
    await emit('claude', 'Stop');
    tick();
    expect(getSnapshot().tone).toBe('idle');
    store.setConfig({ notifyInput: false, agentBadge: true, desktopNotifications: true });
    await emit('claude', 'PermissionRequest');
    tick();
    expect(getSnapshot().alerts).toEqual([]);
    expect(execFile).not.toHaveBeenCalled();
    store.setConfig({ companionAgents: [] });
    await emit('claude', 'UserPromptSubmit');
    tick();
    expect(getSnapshot().tone).toBe('idle');
  });

  it('observes another process changing preferences while a hook is queued or a badge is visible', async () => {
    const replaceSettings = patch => {
      const tmp = path.join(home, 'external.tmp');
      fs.writeFileSync(tmp, JSON.stringify({ ...store.getConfig(), ...patch }));
      fs.renameSync(tmp, path.join(home, 'config.json'));
    };
    const reader = open();
    tick();
    await emit('codex', 'PermissionRequest');
    replaceSettings({ desktopNotifications: false });
    tick();
    expect(reader.getSnapshot().tone).toBe('attention');
    expect(execFile).not.toHaveBeenCalled();
    replaceSettings({ notifyInput: false });
    tick();
    expect(reader.getSnapshot().tone).toBe('idle');
    await emit('claude', 'Stop');
    replaceSettings({ desktopNotifications: true, agentBadge: false });
    tick();
    expect(reader.getSnapshot().badge).toBe('');
    expect(reader.getSnapshot().alerts).toHaveLength(1);
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  it('delivers once if the first mailbox closes with an unprocessed request', async () => {
    const a = open();
    const [firstDir] = fs.readdirSync(cache);
    const b = open();
    const [quitting, survivor] = fs.readdirSync(cache).sort()[0] === firstDir ? [a, b] : [b, a];
    await emit('codex', 'PermissionRequest');
    quitting.close();
    tick();
    expect(survivor.getSnapshot().tone).toBe('attention');
    expect(execFile).toHaveBeenCalledTimes(1);
    const another = open();
    await emit('codex', 'Stop');
    survivor.close();
    another.close();
    expect(fs.readdirSync(cache)).toEqual([]);
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  it('delivers once even if a crashed reader still has a valid lease', async () => {
    const abandoned = path.join(cache, 'companion-000000');
    fs.mkdirSync(abandoned, { mode: 0o700 });
    fs.writeFileSync(path.join(abandoned, 'active'), '');
    const a = open();
    const b = open();
    await emit('claude', 'Stop', { session_id: 'private-session' });
    const tickets = fs.readdirSync(cache).filter(name => name.startsWith('.komado-notify-'));
    expect(tickets).toHaveLength(1);
    expect(tickets[0]).not.toContain('private-session');
    expect(fs.statSync(path.join(cache, tickets[0])).size).toBe(0);
    tick();
    expect(a.getSnapshot().tone).toBe('done');
    expect(b.getSnapshot()).toEqual(a.getSnapshot());
    expect(execFile).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(path.join(cache, tickets[0]))).toBe(false);
    expect(fs.existsSync(abandoned)).toBe(true);
    fs.utimesSync(path.join(abandoned, 'active'), new Date(0), new Date(0));
    await emit('claude', 'PermissionRequest');
    tick();
    expect(fs.existsSync(abandoned)).toBe(false);
    expect(execFile).toHaveBeenCalledTimes(2);
  });

  it('expires abandoned mailboxes, recovers after sleep and never recreates an uninstalled home', async () => {
    expect(monitor.hasRecentMonitor()).toBe(false);
    const { getSnapshot, close } = open();
    expect(monitor.hasRecentMonitor()).toBe(true);
    const dir = path.join(cache, fs.readdirSync(cache)[0]);
    fs.utimesSync(path.join(dir, 'active'), new Date(0), new Date(0));
    expect(monitor.hasRecentMonitor()).toBe(false);
    expect(fs.existsSync(dir)).toBe(true); // diagnostics must leave stale leases alone
    await emit('claude', 'PermissionRequest');
    expect(fs.existsSync(dir)).toBe(false);
    tick();
    await emit('claude', 'Stop');
    tick();
    expect(getSnapshot().tone).toBe('done');
    vi.setSystemTime(Date.now() + 3 * 3600 * 1000);
    tick();
    expect(getSnapshot().tone).toBe('idle');
    store.disablePersistence();
    fs.rmSync(home, { recursive: true });
    expect(monitor.hasRecentMonitor()).toBe(false);
    await emit('codex', 'Stop');
    tick();
    close();
    open();
    expect(fs.existsSync(home)).toBe(false);
  });

  it('keeps the badge on desktop failure and reports failures only for a requested test', async () => {
    const { getSnapshot } = open();
    execFile.mockImplementation((bin, args, options, done) => done({ code: 'ENOENT' }));
    await emit('codex', 'Stop');
    tick();
    expect(getSnapshot().tone).toBe('done');
    await expect(monitor.testNotification()).rejects.toThrow('unavailable');
    execFile.mockImplementationOnce((bin, args, options, done) => done(null));
    await expect(monitor.testNotification()).resolves.toContain('Notification requested');
  });
});

it('chooses native notifications and accepts only fixed desktop text', () => {
  for (const [platform, wsl, bin] of [
    ['linux', false, 'notify-send'], ['linux', true, 'powershell.exe'],
    ['win32', false, 'powershell.exe'], ['darwin', false, 'osascript'],
  ]) {
    const cmd = notificationCommand('attention', 'codex', platform, wsl);
    expect(cmd[0]).toBe(bin);
    expect(cmd.join(' ')).toContain('Codex needs your input.');
    expect(notificationCommand('done', 'private', platform, wsl).join(' ')).not.toContain('private');
  }
  expect(() => notificationCommand('wrong', 'codex')).toThrow('Unknown notification type');
});

it.skipIf(process.platform === 'win32')('leaves a redirected cache parent alone and reports unavailable monitoring', async () => {
  const outside = path.join(home, 'external');
  fs.renameSync(cache, outside);
  fs.symlinkSync(outside, cache, 'dir');
  const stale = '.komado-notify-1000000000000-' + '0'.repeat(20);
  fs.writeFileSync(path.join(outside, stale), 'keep');
  const reader = open();
  await emit('codex', 'UserPromptSubmit');
  tick();
  expect(reader.getSnapshot().unavailable).toBe(true);
  expect(monitor.hasRecentMonitor()).toBe(false);
  expect(fs.readdirSync(outside)).toEqual([stale]);
  fs.unlinkSync(cache);
  fs.mkdirSync(cache);
  tick();
  expect(monitor.hasRecentMonitor()).toBe(true);
  await emit('codex', 'UserPromptSubmit');
  tick();
  expect(reader.getSnapshot().badge).toContain('working');
});
