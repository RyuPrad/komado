import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { render } from 'ink-testing-library';
import { App } from '../src/app.js';

const mocks = vi.hoisted(() => ({
  generation: 0,
  config: { renderer: 'halfblock' },
  source: { label: 'Catalog', search: vi.fn(), getFollows: vi.fn(), getManga: vi.fn(),
    getPages: vi.fn(), loadPageBuffer: async page => page.chapterId },
  progress: new Map(),
}));
vi.mock('../src/sources/mangadex/auth.js', () => ({
  getSessionGeneration: () => mocks.generation, isLoggedIn: () => false,
}));
vi.mock('../src/state/store.js', () => ({
  getConfig: () => mocks.config, subscribeConfig: () => () => {}, getCredentials: () => null,
  getHistoryProblem: () => '', getProgress: key => mocks.progress.get(key), getAllProgress: () => [...mocks.progress.values()],
  setProgress: (key, entry) => mocks.progress.set(key, entry), flushProgress: vi.fn(), setConfig: vi.fn(),
}));
vi.mock('../src/sources/index.js', () => ({
  getSource: () => mocks.source,
  listAllChapters: async () => Array.from({ length: 96 }, (_, i) =>
    ({ id: 'c' + (i + 1), number: String(i + 1), title: 'Episode ' + (i + 1) })),
}));
vi.mock('../src/render/image.js', () => ({
  renderInline: async id => ({ lines: ['Art for ' + id] }),
}));

let view;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const see = text => vi.waitFor(() => expect(view.lastFrame()).toContain(text), { interval: 15, timeout: 1500 });
async function press(...keys) {
  for (const key of keys) {
    await sleep(25);
    view.stdin.write(key);
  }
  await sleep(25);
}
function open(mode) {
  view = render(<App initialRoute={{ name: mode === 'library' ? 'library' : 'search',
    params: { mode, sourceId: 'fixture' } }} />);
}

beforeEach(() => {
  mocks.generation = 0;
  mocks.progress.clear();
  vi.clearAllMocks();
  const manga = id => ({ id, key: 'fixture:' + id, title: 'Manga ' + id, source: 'fixture' });
  const page = ({ limit, offset }) => ({
    data: Array.from({ length: Math.min(limit, 60 - offset) }, (_, i) => manga(String(i + offset + 1))),
    pagination: { limit, offset, total: 60, hasMore: offset + limit < 60 },
  });
  mocks.source.search.mockImplementation(async (_query, opts) => page(opts));
  mocks.source.getFollows.mockImplementation(async opts => page(opts));
  mocks.source.getManga.mockImplementation(async id => manga(id));
  mocks.source.getPages.mockImplementation(async chapterId => [{ chapterId, index: 0 }]);
});
afterEach(() => view.unmount());

it.each(['search', 'browse', 'library'])('restores %s selection, viewport and loaded pages from details', async mode => {
  open(mode);
  if (mode === 'search') await press('Witch Hat Atelier', '\r');
  await see('Manga 1');
  await press('G');
  if (mode !== 'library') {
    await see('/40');
    await press('G');
  }
  await see('/60');
  await press('g', ...Array(10).fill('j'));
  await see('11/60');
  const before = view.lastFrame();
  await press('\r');
  await see('Chapters (96)');
  expect(mocks.source.getManga.mock.calls[0][0]).toBe('11');
  await press('\x1b');
  await see('11/60');
  expect(view.lastFrame()).toBe(before);
  if (mode === 'search') expect(before).toContain('Witch Hat Atelier');
  await press('\r');
  await see('Chapters (96)');
  expect(mocks.source.getManga.mock.calls[1][0]).toBe('11');
  if (mode === 'library') expect(mocks.source.getFollows).toHaveBeenCalledTimes(2);
  else expect(mocks.source.search).toHaveBeenCalledTimes(3);
});

it('does not restore a previous account’s follows after a sign-out in details', async () => {
  open('library');
  await see('Manga 1');
  await press('\r');
  await see('Chapters (96)');
  mocks.generation++;
  mocks.source.getFollows.mockRejectedValueOnce(new Error('Please sign in again'));
  const before = view.frames.length;
  await press('\x1b');
  await see('Please sign in again');
  expect(view.frames.slice(before).join('\n')).not.toContain('Manga 2');
  expect(mocks.source.getFollows).toHaveBeenCalledTimes(2);
});

it('selects the last viewed chapter after n or p and keeps the route back to the catalog', async () => {
  open('browse');
  await see('Manga 1');
  await press('j', '\r');
  await see('Chapters (96)');
  await press('G', '\r');
  await see('Art for c96');
  await press('n', '\x1b');
  await see('96/96');
  expect(view.lastFrame()).toContain('Resume Ch.96 p.1');
  await press('\r', 'p');
  await see('Art for c95');
  await press('\x1b');
  await see('95/96');
  await press('\r', 'n');
  await see('Art for c96');
  await press('\x1b');
  await see('96/96');
  await press('\x1b');
  await see('2/20');
  expect(mocks.source.search).toHaveBeenCalledTimes(1);
});
