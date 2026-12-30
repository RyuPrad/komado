import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from '../src/config.js';
import { normalizeConfig, normalizeCredentials } from '../src/state/preferences.js';
import { launchSettings } from '../src/companion/integrations.js';

it('keeps Settings usable with malformed arrays, preferences or roots', () => {
  for (const raw of [null, [], 'bad']) expect(normalizeConfig(raw)).toEqual(DEFAULT_CONFIG);
  const cfg = normalizeConfig({
    localLibraryPaths: null, contentRating: 'safe', renderer: {}, language: null,
    pageCacheMB: -1, shortcuts: [], companionWidth: 85, companionShortcut: {},
  });
  expect(cfg).toEqual({ ...DEFAULT_CONFIG, pageCacheMB: 0 });
  expect(normalizeConfig({ localLibraryPaths: '/bad', contentRating: null })).toEqual(DEFAULT_CONFIG);
});

it('keeps valid paths as entered and preserves explicit off, automatic and custom preferences', () => {
  const cfg = normalizeConfig({
    localLibraryPaths: [null, '', ' /offline ', '/valid', 7], contentRating: ['safe', {}, ''],
    pageCacheMB: 0, companionAgents: [], companionWidth: 20, language: 'pt-br',
    shortcuts: { back: ['z'] }, newFeature: { enabled: false }, guideSeen: false,
  });
  expect(cfg).toMatchObject({
    localLibraryPaths: [' /offline ', '/valid'], contentRating: ['safe'], pageCacheMB: 0,
    companionAgents: [], companionWidth: 20, language: 'pt-br', shortcuts: { back: ['z'] },
    newFeature: { enabled: false }, guideSeen: false,
  });
  expect(normalizeConfig({ companionAgents: null }).companionAgents).toBeNull();
  expect(normalizeConfig({ companionAgents: [false, 'claude'] }).companionAgents).toEqual(['claude']);
  expect(normalizeConfig({ contentRating: [] }).contentRating).toEqual([]);
});

it('does not turn malformed permissions into opt-ins', () => {
  expect(normalizeConfig({ syncProgress: 'false', desktopNotifications: 0, companionAgents: {} }))
    .toMatchObject({ syncProgress: false, desktopNotifications: false, companionAgents: [] });
});

it('only passes complete personal client credentials through to a token refresh', () => {
  const valid = { clientId: 'client', clientSecret: ' secret ', refreshToken: 'refresh' };
  for (const raw of [null, [], {}, { refreshToken: 'partial' }, { ...valid, clientId: 2 },
    { ...valid, refreshToken: {} }, { ...valid, clientSecret: '   ' }]) {
    expect(normalizeCredentials(raw)).toBeNull();
  }
  expect(normalizeCredentials({ ...valid, password: 'extra', accessToken: 'extra' })).toEqual(valid);
});

describe('preferences on disk', () => {
  let home, config, credentials, store;
  beforeEach(async () => {
    vi.resetModules();
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'komado-preferences-'));
    vi.stubEnv('KOMADO_HOME', home);
    config = path.join(home, 'config.json');
    credentials = path.join(home, 'credentials.json');
    store = await import('../src/state/store.js');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('validates on initial load, external changes and saves without overwriting unrelated data', () => {
    fs.writeFileSync(credentials, 'null');
    fs.writeFileSync(config, '{"localLibraryPaths":null}');
    expect(store.getCredentials()).toBeNull();
    expect(store.getConfig().localLibraryPaths).toEqual([]);
    const external = { localLibraryPaths: [null, 'missing'], contentRating: null, extra: { flag: true } };
    fs.writeFileSync(config, JSON.stringify(external));
    expect(store.refreshConfig().localLibraryPaths).toEqual(['missing']);
    expect(store.setConfig({ language: 'fr' }).contentRating).toEqual(DEFAULT_CONFIG.contentRating);
    expect(JSON.parse(fs.readFileSync(config, 'utf8'))).toMatchObject({ ...external, language: 'fr' });
    expect(fs.readFileSync(credentials, 'utf8')).toBe('null');
  });

  it('allows manual setup with unrelated broken settings but detects a stale runtime view', async () => {
    const { setupPreview } = await import('../src/companion/setup.js');
    const existing = { localLibraryPaths: null, future: { flag: true } };
    fs.writeFileSync(config, JSON.stringify(existing));
    const opts = { terminal: 'manual', agents: [] };
    setupPreview(opts).apply();
    const saved = JSON.parse(fs.readFileSync(config, 'utf8'));
    expect(saved).toMatchObject(existing);
    expect(setupPreview(opts).changed).toBe(false);
    delete saved.future;
    fs.writeFileSync(config, JSON.stringify(saved));
    expect(() => setupPreview(opts)).toThrow(/settings changed/);
  });

  it('keeps shortcut menus accessible but blocks writes with corrupt integration ownership', async () => {
    const { removalPreview, setupPreview } = await import('../src/companion/setup.js');
    const raw = JSON.stringify({ companionManaged: [null] });
    fs.writeFileSync(config, raw);
    expect(launchSettings(store.getConfig(), { terminal: 'tmux' }).shortcut).toBe('prefix+K');
    expect(() => setupPreview({ terminal: 'manual', agents: [] })).toThrow(/setup record/);
    expect(removalPreview).toThrow(/setup record/);
    expect(fs.readFileSync(config, 'utf8')).toBe(raw);
  });
});

it('keeps invalid credential text out of debug output and tolerates an unavailable log file', async () => {
  const { execFileSync } = await import('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'komado-log-'));
  const log = path.join(dir, 'komado.log');
  const source = new URL('../src/state/store.js', import.meta.url).href;
  const run = () => execFileSync(process.execPath, ['--input-type=module', '-e',
    `import * as store from ${JSON.stringify(source)}; store.refreshConfig(); store.getAllProgress(); if (store.getCredentials()) process.exit(1)`],
  { env: { ...process.env, KOMADO_HOME: dir, KOMADO_DEBUG: '1' } });
  try {
    for (const file of ['credentials.json', 'progress.json', 'config.json']) {
      fs.writeFileSync(path.join(dir, file), 'fixture-private-marker');
    }
    run();
    const line = fs.readFileSync(log, 'utf8');
    expect(line).toContain('SyntaxError');
    expect(line).not.toContain('fixture-private-marker');
    fs.renameSync(log, log + '.original');
    fs.mkdirSync(log);
    expect(() => run()).not.toThrow();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
