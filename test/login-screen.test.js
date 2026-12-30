import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render } from 'ink-testing-library';
import { UIContext } from '../src/ui-context.js';
import { LoginScreen } from '../src/components/screens/LoginScreen.js';

const mocks = vi.hoisted(() => ({ login: vi.fn() }));
vi.mock('../src/sources/mangadex/auth.js', () => ({ login: (...args) => mocks.login(...args) }));
beforeEach(() => mocks.login.mockReset());
afterEach(() => vi.restoreAllMocks());

const ctx = { setTyping: () => {}, goBack: () => {}, dimensions: { cols: 80, rows: 24 } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function fillForm(stdin) {
  await sleep(30);
  for (let i = 0; i < 4; i += 1) {
    stdin.write(`field${i}`);
    await sleep(15);
    stdin.write('\r');
    await sleep(15);
  }
}

describe('LoginScreen', () => {
  it('renders the personal-client form without crashing or looping', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { lastFrame, unmount } = render(
      <UIContext.Provider value={ctx}>
        <LoginScreen />
      </UIContext.Provider>,
    );
    await sleep(80);
    const frame = lastFrame();
    const errors = errSpy.mock.calls.map((c) => String(c[0]));
    unmount();
    errSpy.mockRestore();

    expect(errors.some((m) => /Maximum update depth/.test(m))).toBe(false);
    expect(frame).toContain('Log in to MangaDex');
    expect(frame).toContain('Client ID');
    expect(frame).toContain('Password');
  });

  it('rejects multi-field pastes without exposing a secret in an unmasked field', async () => {
    const view = render(<UIContext.Provider value={ctx}><LoginScreen /></UIContext.Provider>);
    try {
      await sleep(30);
      for (const chunk of [
        'id\tSECRET', 'id\rSECRET', 'id\nSECRET', '\x1b[200~id', '\r', 'SECRET', '\x1b[201~',
        '\x1b[200~first\x1b[201~\x1b[200~id\t', 'SECRET', '\x1b[201~',
      ]) view.stdin.write(chunk);
      await vi.waitFor(() => expect(view.lastFrame()).toContain('Paste one field'));
      expect(view.frames.join('\n')).not.toContain('SECRET');
      expect(view.lastFrame()).toContain('› Client ID');
      expect(mocks.login).not.toHaveBeenCalled();
      for (const chunk of ['\x1b[200~cli', 'ent', '\x1b[201~']) view.stdin.write(chunk);
      await vi.waitFor(() => expect(view.lastFrame()).toMatch(/Client ID\s*: client/));
      expect(view.lastFrame()).not.toContain('Paste one field');
    } finally { view.unmount(); }
  });

  it('keeps a login draft and field navigation across split key sequences', async () => {
    const goBack = vi.fn();
    const view = render(<UIContext.Provider value={{ ...ctx, goBack }}><LoginScreen /></UIContext.Provider>);
    try {
      await sleep(30);
      for (const chunk of ['ac', '\x1b', '[D', 'b', '\x1b', '[', 'B']) view.stdin.write(chunk);
      await vi.waitFor(() => expect(view.lastFrame()).toContain('› Client Secret'));
      expect(view.lastFrame()).toContain('abc');
      expect(goBack).not.toHaveBeenCalled();
      await sleep(15);
      view.stdin.write('\x1b[200~unfinished');
      view.stdin.write('\x1b');
      await vi.waitFor(() => expect(goBack).toHaveBeenCalledOnce());
    } finally { view.unmount(); }
  });

  it.each([[80, 8], [27, 5]])('keeps typed sign-in errors inside %i×%i', async (cols, rows) => {
    mocks.login.mockRejectedValueOnce(Object.assign(new Error('Login failed. Check your details.'), { statusCode: 401 }));
    const view = render(
      <UIContext.Provider value={{ ...ctx, dimensions: { cols, rows } }}><LoginScreen /></UIContext.Provider>,
    );
    try {
      await fillForm(view.stdin);
      await vi.waitFor(() => expect(view.lastFrame()).toContain('Login failed'));
      expect(view.lastFrame().split('\n').length).toBeLessThan(rows);
      expect(view.lastFrame()).toContain('Password');
    } finally { view.unmount(); }
  });

  it('cancels a busy login with Escape and ignores its eventual success', async () => {
    let resolve;
    mocks.login.mockImplementation(() => new Promise((r) => { resolve = r; }));
    const goBack = vi.fn();
    const { stdin, lastFrame, unmount } = render(
      <UIContext.Provider value={{ ...ctx, goBack }}><LoginScreen /></UIContext.Provider>,
    );
    await fillForm(stdin);
    expect(mocks.login).toHaveBeenCalledTimes(1);
    expect(lastFrame()).toContain('Signing in');
    const signal = mocks.login.mock.calls[0][1].signal;
    stdin.write('\x1b');
    await sleep(20);
    expect(signal.aborted).toBe(true);
    expect(goBack).toHaveBeenCalledTimes(1);
    resolve(true);
    await sleep(20);
    expect(goBack).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('aborts an unmounted login and ignores a late error', async () => {
    let reject;
    mocks.login.mockImplementation(() => new Promise((_, r) => { reject = r; }));
    const goBack = vi.fn();
    const { stdin, unmount } = render(
      <UIContext.Provider value={{ ...ctx, goBack }}><LoginScreen /></UIContext.Provider>,
    );
    await fillForm(stdin);
    const signal = mocks.login.mock.calls[0][1].signal;
    unmount();
    expect(signal.aborted).toBe(true);
    reject(new Error('late failure'));
    await sleep(20);
    expect(goBack).not.toHaveBeenCalled();
  });

  it('ignores success immediately after unmounting a busy form', async () => {
    let resolve;
    mocks.login.mockImplementation(() => new Promise((r) => { resolve = r; }));
    const goBack = vi.fn();
    const { stdin, unmount } = render(
      <UIContext.Provider value={{ ...ctx, goBack }}><LoginScreen /></UIContext.Provider>,
    );
    await fillForm(stdin);
    unmount();
    resolve(true);
    await sleep(20);
    expect(goBack).not.toHaveBeenCalled();
  });
});

it.each([61, 27])('keeps labels and long masked and unmasked edits visible at %i columns', async cols => {
  const view = render(
    <UIContext.Provider value={{ ...ctx, dimensions: { cols, rows: 18 } }}><LoginScreen /></UIContext.Provider>,
  );
  try {
    await sleep(30);
    if (cols === 61) expect(view.lastFrame()).toContain('Username / email:');
    const id = 'A'.repeat(120) + 'Z';
    for (const key of [id, '\r', 'mock👍🏽x', '\x7f', '\x7f']) {
      view.stdin.write(key);
      await sleep(25);
      if (key === id) expect(view.lastFrame()).toContain('AZ');
    }
    expect(view.lastFrame()).toContain('****');
    expect(view.lastFrame()).not.toContain('mock');
    for (const key of ['\r', 'user', '\r', ' p👩‍💻 ', '\r']) {
      view.stdin.write(key);
      await sleep(25);
    }
    expect(mocks.login.mock.calls[0][0]).toEqual({ clientId: id, clientSecret: 'mock', username: 'user', password: ' p👩‍💻 ' });
  } finally { view.unmount(); }
});
