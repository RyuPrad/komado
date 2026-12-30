import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'ink-testing-library';
import { UIContext } from '../src/ui-context.js';
import { displayWidth } from '../src/lib/text.js';

const mocks = vi.hoisted(() => ({
  entries: [],
  progress: null,
  chapters: [],
  scan: vi.fn(),
  getManga: vi.fn(),
  listAllChapters: vi.fn(),
}));

vi.mock('../src/state/store.js', () => ({
  getAllProgress: () => mocks.entries,
  getCredentials: () => null,
  getProgress: () => mocks.progress,
}));
vi.mock('../src/sources/index.js', () => ({
  getSource: id => ({ scan: id === 'local' ? mocks.scan : undefined, getManga: (...args) => mocks.getManga(...args) }),
  listAllChapters: (...args) => mocks.listAllChapters(...args),
}));

const { ContinueScreen, findResumeChapter } = await import('../src/components/screens/ContinueScreen.js');
const { MangaScreen } = await import('../src/components/screens/MangaScreen.js');

const manga = {
  source: 'test', id: 'm1', key: 'test:m1', title: 'Test Manga', authors: [], tags: [],
};
const entry = {
  source: 'test',
  mangaId: 'm1',
  mangaTitle: 'Test Manga',
  chapterId: 'old-id',
  chapterNumber: '12',
  chapterVolume: '3',
  page: 6,
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(check) {
  for (let i = 0; i < 100; i += 1) {
    if (check()) return;
    await sleep(5);
  }
  throw new Error('timed out waiting for condition');
}

beforeEach(() => {
  mocks.entries = [{ ...entry }];
  mocks.progress = { ...entry };
  mocks.chapters = [];
  mocks.scan.mockReset();
  mocks.getManga.mockReset().mockResolvedValue(manga);
  mocks.listAllChapters.mockReset().mockImplementation(async () => mocks.chapters);
});

describe('ContinueScreen recovery', () => {
  it('rescans on a second attempt after reconnecting a local library', async () => {
    mocks.entries = [{ ...entry, source: 'local' }];
    let connected = false;
    mocks.scan.mockImplementation(() => { mocks.chapters = connected ? [{ id: entry.chapterId }] : []; });
    mocks.listAllChapters.mockImplementation(async () => {
      if (!mocks.chapters.length) throw Error('Library missing');
      return mocks.chapters;
    });
    const openReader = vi.fn();
    const view = render(
      <UIContext.Provider value={{ dimensions: { cols: 80, rows: 24 }, openReader }}>
        <ContinueScreen />
      </UIContext.Provider>,
    );
    try {
      await sleep(20);
      view.stdin.write('\r');
      await waitFor(() => view.lastFrame().includes('Library missing'));
      connected = true;
      view.stdin.write('\r');
      await waitFor(() => openReader.mock.calls.length > 0);
      expect(mocks.scan).toHaveBeenCalledTimes(2);
      expect(openReader).toHaveBeenCalledWith(expect.objectContaining({ startPage: entry.page }));
    } finally { view.unmount(); }
  });

  it('keeps long history rows selectable inside a short narrow viewport', async () => {
    mocks.entries = Array.from({ length: 16 }, (_, i) => ({
      ...entry, mangaId: `m${i}`, mangaTitle: '日本語の長いタイトル'.repeat(5),
    }));
    const view = render(
      <UIContext.Provider value={{ dimensions: { cols: 28, rows: 8 }, openReader: vi.fn(), navigate: vi.fn() }}>
        <ContinueScreen />
      </UIContext.Provider>,
    );
    await sleep(25);
    view.stdin.write('G');
    await sleep(25);
    const lines = view.lastFrame().split('\n');
    expect(lines.length).toBeLessThanOrEqual(7);
    expect(lines.every((line) => displayWidth(line) <= 26)).toBe(true);
    view.stdin.write('\r');
    await waitFor(() => mocks.getManga.mock.calls.length === 1);
    expect(mocks.getManga.mock.calls[0][0]).toBe('m15');
    view.unmount();
  });

  it.each([true, false])('ignores an abandoned opening after unmount (exact match: %s)', async (exact) => {
    let resolveChapters;
    mocks.listAllChapters.mockImplementation(() => new Promise((resolve) => { resolveChapters = resolve; }));
    const openReader = vi.fn();
    const navigate = vi.fn();
    const view = render(
      <UIContext.Provider value={{ dimensions: { cols: 80, rows: 24 }, openReader, navigate }}>
        <ContinueScreen />
      </UIContext.Provider>,
    );
    await sleep(20);
    view.stdin.write('\r');
    await waitFor(() => mocks.listAllChapters.mock.calls.length === 1);
    const signal = mocks.listAllChapters.mock.calls[0][2].signal;
    expect(mocks.getManga.mock.calls[0][1].signal).toBe(signal);
    view.unmount();
    expect(signal.aborted).toBe(true);
    // This source deliberately ignores cancellation, as local filesystem work can.
    resolveChapters([{ id: exact ? 'old-id' : 'different', number: exact ? '12' : '1', volume: '3' }]);
    await sleep(25);
    expect(openReader).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('resumes an exact chapter id at the saved page', async () => {
    mocks.chapters = [{ id: 'old-id', number: '12', volume: '3' }];
    const openReader = vi.fn();
    const navigate = vi.fn();
    const { stdin, unmount } = render(
      <UIContext.Provider value={{ dimensions: { cols: 80, rows: 24 }, openReader, navigate }}>
        <ContinueScreen />
      </UIContext.Provider>,
    );

    await sleep(20);
    stdin.write('\r');
    await waitFor(() => openReader.mock.calls.length > 0);
    unmount();

    expect(openReader).toHaveBeenCalledWith(expect.objectContaining({
      chapters: mocks.chapters,
      chapterIndex: 0,
      startPage: 6,
    }));
    expect(navigate).not.toHaveBeenCalled();
  });

  it('accepts only a unique volume-and-number fallback after an id change', () => {
    const chapters = [
      { id: 'replacement', number: 12, volume: 3 },
      { id: 'other-volume', number: '12', volume: '4' },
    ];
    expect(findResumeChapter(chapters, entry)).toEqual({ index: 0, exact: false });
    expect(findResumeChapter(chapters, { ...entry, chapterVolume: null })).toBeNull();
  });

  it('does not treat positional local chapter numbers as a safe fallback', () => {
    expect(findResumeChapter(
      [{ id: '/library/manga#path:new', number: '12', volume: null }],
      { ...entry, source: 'local', chapterId: '/library/manga#12' },
    )).toBeNull();
  });

  it('starts a replacement chapter at page one instead of reusing its saved offset', async () => {
    mocks.chapters = [{ id: 'replacement', number: '12', volume: '3' }];
    const openReader = vi.fn();
    const { stdin, unmount } = render(
      <UIContext.Provider value={{
        dimensions: { cols: 80, rows: 24 }, openReader, navigate: vi.fn(),
      }}>
        <ContinueScreen />
      </UIContext.Provider>,
    );

    await sleep(20);
    stdin.write('\r');
    await waitFor(() => openReader.mock.calls.length > 0);
    unmount();

    expect(openReader).toHaveBeenCalledWith(expect.objectContaining({
      chapterIndex: 0,
      startPage: 0,
    }));
  });

  it('opens the chapter list with an actionable notice when no safe match exists', async () => {
    mocks.chapters = [{ id: 'different', number: '1', volume: '1' }];
    const openReader = vi.fn();
    const navigate = vi.fn();
    const { stdin, unmount } = render(
      <UIContext.Provider value={{ dimensions: { cols: 80, rows: 24 }, openReader, navigate }}>
        <ContinueScreen />
      </UIContext.Provider>,
    );

    await sleep(20);
    stdin.write('\r');
    await waitFor(() => navigate.mock.calls.length > 0);
    unmount();

    expect(openReader).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith('manga', expect.objectContaining({
      sourceId: 'test',
      manga,
      resumeUnavailableFor: 'old-id',
      notice: expect.stringMatching(/saved chapter is no longer available/i),
    }));
  });

  it('keeps the highlighted chapter selectable in a narrow split after resizing', async () => {
    const openReader = vi.fn();
    mocks.chapters = Array.from({ length: 20 }, (_, i) => ({
      id: String(i), number: String(i + 1), title: '長いタイトル'.repeat(6),
    }));
    const screen = (cols, rows) => (
      <UIContext.Provider value={{ dimensions: { cols, rows }, openReader }}>
        <MangaScreen params={{ sourceId: 'test', manga }} />
      </UIContext.Provider>
    );
    const app = render(screen(80, 24));
    try {
      await waitFor(() => app.lastFrame().includes('1/20'));
      await sleep(25);
      app.stdin.write('G');
      await sleep(35);
      app.rerender(screen(21, 7));
      await sleep(35);
      const lines = app.lastFrame().split('\n');
      expect(app.lastFrame()).toContain('Chapters (20)');
      expect(app.lastFrame()).toContain('20/20');
      expect(lines.length).toBeLessThanOrEqual(6);
      expect(lines.every(line => displayWidth(line) <= 19)).toBe(true);
      app.stdin.write('\r');
      await waitFor(() => openReader.mock.calls.length === 1);
      expect(openReader.mock.calls[0][0].chapterIndex).toBe(19);
    } finally { app.unmount(); }
  });

  it('shows the recovery notice and suppresses the stale resume shortcut', async () => {
    mocks.chapters = [{ id: 'different', number: '1', volume: '1' }];
    const { lastFrame, unmount } = render(
      <UIContext.Provider value={{
        dimensions: { cols: 80, rows: 24 },
        openReader: vi.fn(),
      }}>
        <MangaScreen params={{
          sourceId: 'test',
          manga,
          notice: 'Saved chapter unavailable. Choose another chapter.',
          resumeUnavailableFor: 'old-id',
        }} />
      </UIContext.Provider>,
    );
    await sleep(30);
    const frame = lastFrame();
    unmount();

    expect(frame).toContain('Saved chapter unavailable. Choose another chapter.');
    expect(frame).not.toContain('(press r)');
  });

  it('hides an unavailable saved chapter when manga is opened outside Continue', async () => {
    mocks.chapters = [{ id: 'different', number: '1', volume: '1' }];
    const { lastFrame, unmount } = render(
      <UIContext.Provider value={{
        dimensions: { cols: 80, rows: 24 },
        openReader: vi.fn(),
      }}>
        <MangaScreen params={{ sourceId: 'test', manga }} />
      </UIContext.Provider>,
    );
    await waitFor(() => lastFrame().includes('Chapters (1)'));
    const frame = lastFrame();
    unmount();

    expect(frame).not.toContain('(press r)');
    expect(frame).not.toContain('Resume Ch.12');
  });

  it('restores Resume and clears the stale notice after valid progress replaces it', async () => {
    mocks.progress = { ...entry, chapterId: 'new-valid-id', chapterNumber: '13', page: 2 };
    mocks.chapters = [{ id: 'new-valid-id', number: '13', volume: '3' }];
    const { lastFrame, unmount } = render(
      <UIContext.Provider value={{
        dimensions: { cols: 80, rows: 24 },
        openReader: vi.fn(),
      }}>
        <MangaScreen params={{
          sourceId: 'test',
          manga,
          notice: 'Saved chapter unavailable. Choose another chapter.',
          resumeUnavailableFor: 'old-id',
        }} />
      </UIContext.Provider>,
    );
    await waitFor(() => lastFrame().includes('(press r)'));
    const frame = lastFrame();
    unmount();

    expect(frame).toContain('Resume Ch.13 p.3');
    expect(frame).not.toContain('Saved chapter unavailable');
  });
});
