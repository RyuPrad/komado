import { it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

let home, first, second, network;
const creds = { clientId: 'a', clientSecret: 's', refreshToken: 'one' };
const next = { ...creds, clientId: 'b', refreshToken: 'two' };
const response = () => Response.json({ access_token: 'A', refresh_token: 'rotated' });
async function windowModules() {
  vi.resetModules();
  const store = await import('../src/state/store.js');
  const auth = await import('../src/sources/mangadex/auth.js');
  const source = await import('../src/sources/mangadex/index.js');
  return { store, auth, source };
}
beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'komado-account-'));
  vi.stubEnv('KOMADO_HOME', home);
  network = vi.fn(async () => new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', network);
  first = await windowModules();
  first.store.setCredentials(creds);
  second = await windowModules();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

it.each(['logout', 'replacement', 'invalid_grant'])('guards a pending refresh against external %s', async action => {
  let finish;
  network.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const pending = first.auth.getAccessToken();
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
  if (action === 'logout') second.auth.logout();
  else second.store.setCredentials(next);
  if (action === 'invalid_grant') {
    finish(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    await expect(pending).rejects.toMatchObject({ oauthError: 'invalid_grant' });
  } else {
    finish(response());
    expect(await pending).toBeNull();
  }
  const reopened = await windowModules();
  for (const { store } of [first, second, reopened]) {
    expect(store.getCredentials()).toEqual(action === 'logout' ? null : next);
  }
});

it('does not spend one rotating token in two processes while a refresh is pending', async () => {
  let finish;
  network.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const pending = first.auth.getAccessToken();
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
  try {
    await expect(second.auth.getAccessToken()).rejects.toThrow(/another window/);
    expect(network).toHaveBeenCalledTimes(1);
  } finally {
    finish(response());
    await pending;
  }
  expect(second.store.getCredentials()?.refreshToken).toBe('rotated');
});

it('invalidates a warm token and drops private responses after an external account change', async () => {
  network.mockResolvedValueOnce(response());
  expect(await first.auth.getAccessToken()).toBe('A');
  const before = first.auth.getSessionGeneration();
  let finish;
  network.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const request = first.source.getReadMarkers('m');
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
  second.auth.logout();
  finish(Response.json({ data: ['c'] }));
  await expect(request).rejects.toThrow(/account changed/);
  expect(first.auth.getSessionGeneration()).not.toBe(before);
  expect(await first.auth.getAccessToken()).toBeNull();
});

it('checks sync permission across windows at chapter completion and on HTTP retry', async () => {
  first.store.getConfig();
  second.store.setConfig({ syncProgress: false });
  await first.source.syncChapterRead('m', 'first');
  expect(network).not.toHaveBeenCalled();
  second.store.setConfig({ syncProgress: true });
  network.mockResolvedValueOnce(response()).mockImplementationOnce(() => {
    second.store.setConfig({ syncProgress: false });
    return new Response(null, { status: 429, headers: { 'Retry-After': '0' } });
  });
  await first.source.syncChapterRead('m', 'second');
  expect(network).toHaveBeenCalledTimes(2);
  second.store.setConfig({ syncProgress: true });
  await first.source.syncChapterRead('m', 'second');
  expect(network).toHaveBeenCalledTimes(3);
});

it('fails closed for corrupt or unavailable preferences and recovers without rewriting', async () => {
  const file = path.join(home, 'config.json');
  fs.writeFileSync(file, '{');
  const closed = { syncProgress: false, desktopNotifications: false, agentBadge: false, companionAgents: [] };
  expect(first.store.getConfig()).toMatchObject(closed);
  expect(fs.readFileSync(file, 'utf8')).toBe('{');
  fs.writeFileSync(file, '{}');
  expect(first.store.refreshConfig().syncProgress).toBe(true);
  fs.renameSync(file, file + '.old');
  fs.mkdirSync(file);
  expect(first.store.refreshConfig()).toMatchObject(closed);
  await first.source.syncChapterRead('m', 'c');
  expect(network).not.toHaveBeenCalled();
  fs.rmdirSync(file);
  fs.renameSync(file + '.old', file);
  expect(first.store.refreshConfig().desktopNotifications).toBe(true);
});
