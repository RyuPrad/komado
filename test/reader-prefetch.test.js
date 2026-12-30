import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'ink-testing-library';
import { UIContext } from '../src/ui-context.js';

const mocks = vi.hoisted(() => ({
  config: {},
  getPages: vi.fn(),
  loadPageBuffer: vi.fn(),
  invalidatePage: vi.fn(),
  renderInline: vi.fn(),
  setProgress: vi.fn(),
  syncChapterRead: vi.fn(),
  imageSize: vi.fn(),
}));

vi.mock('../src/sources/index.js', () => ({
  getSource: () => ({
    getPages: (...args) => mocks.getPages(...args),
    loadPageBuffer: (...args) => mocks.loadPageBuffer(...args),
    invalidatePage: (...args) => mocks.invalidatePage(...args),
    syncChapterRead: (...args) => mocks.syncChapterRead(...args),
  }),
}));
vi.mock('../src/state/store.js', () => ({
  getConfig: () => ({ renderer: 'halfblock', ...mocks.config }),
  setProgress: (...args) => mocks.setProgress(...args),
}));
vi.mock('../src/render/image.js', () => ({
  renderInline: (...args) => mocks.renderInline(...args),
  imageSize: (...args) => mocks.imageSize(...args),
}));
vi.mock('../src/render/detect.js', () => ({
  pickInlineBackend: () => 'halfblock',
  RENDERER_CYCLE: ['auto', 'halfblock'],
}));

const { ReaderScreen } = await import('../src/components/screens/ReaderScreen.js');

const pages = [{ index: 0 }, { index: 1 }];
const params = {
  sourceId: 'test',
  manga: { id: 'm1', key: 'test:m1', title: 'Test Manga' },
  chapters: [{ id: 'c1', number: '1', volume: '1' }],
  chapterIndex: 0,
  startPage: 0,
};

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(check) {
  for (let i = 0; i < 50; i += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('timed out waiting for condition');
}

function renderReader(readerParams = params) {
  return render(
    <UIContext.Provider value={{ dimensions: { cols: 80, rows: 24 } }}>
      <ReaderScreen params={readerParams} />
    </UIContext.Provider>,
  );
}

beforeEach(() => {
  mocks.config = {};
  mocks.getPages.mockReset().mockResolvedValue(pages);
  mocks.loadPageBuffer.mockReset();
  mocks.invalidatePage.mockReset();
  mocks.renderInline.mockReset().mockImplementation(async (buf) => ({
    lines: [`rendered-${buf.toString()}`],
  }));
  mocks.setProgress.mockReset();
  mocks.syncChapterRead.mockReset();
  mocks.imageSize.mockReset().mockResolvedValue({ width: 800, height: 10000 });
});

describe('ReaderScreen controls', () => {
  it.each(['imageSize', 'renderInline', 'loadPageBuffer'])('invalidates only downloaded bytes after a %s failure', async stage => {
    const buf = Buffer.from('corrupt');
    mocks.config = { defaultFit: true };
    mocks.getPages.mockResolvedValue([pages[0]]);
    mocks.loadPageBuffer.mockResolvedValue(buf);
    mocks[stage].mockRejectedValueOnce(new Error('test failure'));
    const { lastFrame, unmount } = renderReader();
    try {
      await waitFor(() => lastFrame().includes('test failure'));
      if (stage === 'loadPageBuffer') expect(mocks.invalidatePage).not.toHaveBeenCalled();
      else expect(mocks.invalidatePage).toHaveBeenCalledWith(pages[0], buf);
      expect(mocks.setProgress).not.toHaveBeenCalled();
    } finally { unmount(); }
  });

  it('advances on a complete unmodified click in the body and ignores chrome and drags', async () => {
    vi.stubEnv('KOMADO_NO_MOUSE', '0');
    mocks.loadPageBuffer.mockImplementation(async (page) => Buffer.from(page.index ? 'B' : 'A'));
    const { lastFrame, stdin, unmount } = renderReader();
    try {
      await waitFor(() => lastFrame().includes('rendered-A'));
      for (const [x, y] of [[0, 2], [81, 4], [2, 1], [3, 22], [3, 23]]) {
        stdin.write(`\x1b[<0;${x};${y}M\x1b[<0;${x};${y}m`);
      }
      stdin.write('\x1b[<0;4;4M\x1b[<0;5;4m');
      stdin.write('\x1b[<0;4;4M\x1b[<32;5;4M\x1b[<0;4;4m');
      stdin.write('\x1b[<4;4;4M\x1b[<4;4;4m');
      stdin.write('\x1b[<0;80;'); // outer margin of the reading area
      expect(lastFrame()).toContain('rendered-A');
      stdin.write('21M\x1b[<0;80;21m');
      await waitFor(() => lastFrame().includes('rendered-B'));
      await waitFor(() => mocks.setProgress.mock.calls.length === 2);
      expect(mocks.setProgress.mock.calls.map(([, value]) => value.page)).toEqual([0, 1]);
    } finally {
      unmount();
      vi.unstubAllEnvs();
    }
  });

  it('uses configured controls, keeps the image anchor through resizing and restores it after panels', async () => {
    const events = new Set();
    let snapshot = { badge: 'Working', tone: 'working', alerts: [] };
    const monitor = {
      subscribe: (fn) => { events.add(fn); return () => events.delete(fn); },
      getSnapshot: () => snapshot,
      acknowledge: vi.fn(),
    };
    mocks.config = { clickToAdvance: false, shortcuts: { scrollDown: ['v'] } };
    mocks.loadPageBuffer.mockImplementation(async (page) => Buffer.from(page.index ? 'B' : 'A'));
    mocks.renderInline.mockImplementation(async (_, { cols }) => ({
      lines: Array.from({ length: cols }, (_unused, i) => `row-${i}.`),
    }));
    const view = (cols) => (
      <UIContext.Provider value={{ dimensions: { cols, rows: 24 }, monitor }}>
        <ReaderScreen params={params} />
      </UIContext.Provider>
    );
    const { lastFrame, stdin, rerender, unmount } = render(view(82));
    try {
      await waitFor(() => lastFrame().includes('row-0.'));
      stdin.write('jvv\x1b[<0;4;4M\x1b[<0;4;4m');
      await waitFor(() => lastFrame().includes('row-2.') && !lastFrame().includes('row-1.'));
      for (const [width, top] of [[42, 1], [22, 0], [82, 2]]) {
        rerender(view(width));
        await waitFor(() => lastFrame().split('\n')[1]?.includes(`row-${top}.`));
      }
      expect(mocks.setProgress).toHaveBeenCalledTimes(1);
      const before = mocks.renderInline.mock.calls.length;
      const saves = mocks.setProgress.mock.calls.length;
      snapshot = { badge: 'Needs input', tone: 'attention', alerts: ['Approve this?'] };
      for (const notify of events) notify();
      await waitFor(() => lastFrame().includes('Needs input'));
      for (const [key, title] of [['?', 'Reader shortcuts'], ['i', 'Approve this?']]) {
        stdin.write(key);
        await waitFor(() => lastFrame().includes(title));
        stdin.write('l');
        stdin.write(key);
        await waitFor(() => lastFrame().split('\n')[1]?.includes('row-2.'));
      }
      expect(monitor.acknowledge).toHaveBeenCalledTimes(1);
      expect(mocks.setProgress).toHaveBeenCalledTimes(saves);
      expect(mocks.renderInline).toHaveBeenCalledTimes(before);
    } finally {
      unmount();
    }
  });
});

describe('ReaderScreen prefetch', () => {
  it('does not save or complete a final page before its output is ready', async () => {
    const pageB = deferred();
    mocks.loadPageBuffer.mockImplementation((page) => (
      page.index === 0 ? Promise.resolve(Buffer.from('A')) : pageB.promise
    ));
    const { lastFrame, stdin, unmount } = renderReader();
    try {
      await waitFor(() => lastFrame().includes('rendered-A'));
      stdin.write('l');
      await waitFor(() => lastFrame().includes('Rendering page 2'));
      expect(mocks.setProgress.mock.calls.map(([, entry]) => entry.page)).toEqual([0]);
      expect(mocks.syncChapterRead).not.toHaveBeenCalled();

      pageB.reject(new Error('page two failed'));
      await waitFor(() => lastFrame().includes('page two failed'));
      expect(mocks.setProgress.mock.calls.map(([, entry]) => entry.page)).toEqual([0]);
      expect(mocks.syncChapterRead).not.toHaveBeenCalled();
    } finally {
      unmount();
    }
  });

  it('saves progress when returning to a completed cached page', async () => {
    mocks.loadPageBuffer.mockImplementation(async (page) => Buffer.from(page.index ? 'B' : 'A'));
    const { lastFrame, stdin, unmount } = renderReader();
    try {
      await waitFor(() => lastFrame().includes('rendered-A'));
      await waitFor(() => mocks.renderInline.mock.calls.some(([buffer]) => buffer.toString() === 'B'));
      stdin.write('l');
      await waitFor(() => lastFrame().includes('rendered-B'));
      stdin.write('h');
      await waitFor(() => lastFrame().includes('rendered-A'));
      await waitFor(() => mocks.setProgress.mock.calls.length === 3);
      expect(mocks.setProgress.mock.calls.map(([, entry]) => entry.page)).toEqual([0, 1, 0]);
      expect(mocks.loadPageBuffer).toHaveBeenCalledTimes(2);
      expect(mocks.syncChapterRead).toHaveBeenCalledWith('m1', 'c1');
    } finally {
      unmount();
    }
  });

  it('reports empty chapters and can advance to a chapter with pages', async () => {
    mocks.getPages.mockImplementation(async (id) => id === 'c1' ? [] : [{ index: 0 }]);
    mocks.loadPageBuffer.mockResolvedValue(Buffer.from('A'));
    const { lastFrame, stdin, unmount } = renderReader({
      ...params,
      chapters: [...params.chapters, { id: 'c2', number: '2' }],
    });
    try {
      await waitFor(() => lastFrame().includes('This chapter has no pages.'));
      expect(lastFrame()).not.toContain('1/0');
      expect(mocks.setProgress).not.toHaveBeenCalled();
      expect(mocks.syncChapterRead).not.toHaveBeenCalled();
      stdin.write('n');
      await waitFor(() => lastFrame().includes('rendered-A'));
      await waitFor(() => mocks.setProgress.mock.calls.length > 0);
      expect(mocks.setProgress.mock.calls.map(([, entry]) => entry.chapterId)).toEqual(['c2']);
    } finally {
      unmount();
    }
  });

  it('fits tall pages with a one-column minimum and a backend height limit', async () => {
    mocks.loadPageBuffer.mockResolvedValue(Buffer.from('A'));
    const { lastFrame, stdin, unmount } = renderReader();
    try {
      await waitFor(() => lastFrame().includes('rendered-A'));
      stdin.write('f');
      await waitFor(() => mocks.renderInline.mock.calls.some(([, options]) => options.maxRows === 20));
      const fitCalls = mocks.renderInline.mock.calls.filter(([, options]) => options.maxRows === 20);
      expect(fitCalls.every(([, options]) => options.cols === 3)).toBe(true);
    } finally {
      unmount();
    }
  });

  it('joins an in-flight prefetched render when the user reaches that page', async () => {
    const pageB = deferred();
    mocks.loadPageBuffer.mockImplementation((page) => (
      page.index === 0 ? Promise.resolve(Buffer.from('A')) : pageB.promise
    ));
    const { lastFrame, stdin, unmount } = renderReader();
    await waitFor(() => mocks.loadPageBuffer.mock.calls.some(([page]) => page.index === 1));

    stdin.write('l');
    await new Promise((resolve) => setTimeout(resolve, 10));
    pageB.resolve(Buffer.from('B'));
    await waitFor(() => lastFrame().includes('rendered-B'));
    const readyFrame = lastFrame();
    unmount();

    const pageBLoads = mocks.loadPageBuffer.mock.calls.filter(([page]) => page.index === 1);
    const pageBRenders = mocks.renderInline.mock.calls.filter(([buf]) => buf.toString() === 'B');
    expect(pageBLoads).toHaveLength(1);
    expect(pageBRenders).toHaveLength(1);
    expect(readyFrame).toMatch(/\b2\/2\b/);
  });

  it('evicts a rejected prefetch so the foreground render can retry', async () => {
    const firstPageB = deferred();
    let pageBAttempts = 0;
    mocks.loadPageBuffer.mockImplementation((page) => {
      if (page.index === 0) return Promise.resolve(Buffer.from('A'));
      pageBAttempts += 1;
      return pageBAttempts === 1 ? firstPageB.promise : Promise.resolve(Buffer.from('B-retry'));
    });
    const { lastFrame, stdin, unmount } = renderReader();
    await waitFor(() => pageBAttempts === 1);

    firstPageB.reject(new Error('prefetch failed'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    stdin.write('l');
    await waitFor(() => lastFrame().includes('rendered-B-retry'));
    const readyFrame = lastFrame();
    unmount();

    expect(pageBAttempts).toBe(2);
    expect(readyFrame).toMatch(/\b2\/2\b/);
  });

  it('never keys old descriptors as the new chapter during a chapter change', async () => {
    const nextChapter = deferred();
    const oldPages = [{ id: 'old-0', index: 0 }, { id: 'old-1', index: 1 }];
    const newPages = [{ id: 'new-0', index: 0 }];
    mocks.getPages.mockImplementation((chapterId) => (
      chapterId === 'c1' ? Promise.resolve(oldPages) : nextChapter.promise
    ));
    mocks.loadPageBuffer.mockImplementation(async (descriptor) => Buffer.from(descriptor.id));

    const readerParams = {
      ...params,
      chapters: [
        { id: 'c1', number: '1', volume: '1' },
        { id: 'c2', number: '2', volume: '1' },
      ],
      startPage: 1,
    };
    const { lastFrame, stdin, unmount } = renderReader(readerParams);
    await waitFor(() => lastFrame().includes('rendered-old-1'));

    stdin.write('n');
    await waitFor(() => mocks.getPages.mock.calls.some(([id]) => id === 'c2'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mocks.loadPageBuffer.mock.calls.some(([descriptor]) => descriptor.id === 'old-0')).toBe(false);

    nextChapter.resolve(newPages);
    await waitFor(() => lastFrame().includes('rendered-new-0'));
    const readyFrame = lastFrame();
    unmount();

    expect(readyFrame).toMatch(/Ch\. 2/);
    expect(readyFrame).not.toContain('rendered-old-0');
  });
});

describe('ReaderScreen cross-chapter prefetch', () => {
  const twoChapters = {
    ...params,
    chapters: [
      { id: 'c1', number: '1', volume: '1' },
      { id: 'c2', number: '2', volume: '1' },
    ],
  };
  const pagesFor = (chapterId, count) => (
    Array.from({ length: count }, (_, index) => ({ id: `${chapterId}-${index}`, index }))
  );
  beforeEach(() => {
    mocks.loadPageBuffer.mockImplementation(async (descriptor) => Buffer.from(descriptor.id));
  });

  it.each(['revision', 'cacheKey'])('ignores prefetched artwork after a changed %s', async field => {
    let revision = 'old';
    mocks.getPages.mockImplementation(async id => (
      id === 'c1' ? pagesFor(id, 1) : [{ id: revision, [field]: revision, index: 0 }]
    ));
    const { lastFrame, stdin, unmount } = renderReader(twoChapters);
    try {
      await waitFor(() => lastFrame().includes('rendered-c1-0'));
      await waitFor(() => mocks.renderInline.mock.calls.some(([buf]) => buf.toString() === 'old'));
      revision = 'new';
      stdin.write('n');
      await waitFor(() => lastFrame().includes('rendered-new'));
      await waitFor(() => mocks.setProgress.mock.calls.length === 2);
      expect(mocks.setProgress.mock.calls.map(([, value]) => value.chapterId)).toEqual(['c1', 'c2']);
    } finally { unmount(); }
  });

  it.each([['\x1b[D', 2], ['p', 0]])('resolves %j against the previous chapter’s page count', async (key, target) => {
    const previous = deferred();
    mocks.getPages.mockImplementation(async (id) => id === 'c1' ? previous.promise : pagesFor(id, 2));
    const { lastFrame, stdin, unmount } = renderReader({ ...twoChapters, chapterIndex: 1 });
    try {
      await waitFor(() => lastFrame().includes('rendered-c2-0') && mocks.setProgress.mock.calls.length === 1);
      stdin.write(key);
      await waitFor(() => mocks.getPages.mock.calls.some(([id]) => id === 'c1'));
      stdin.write('l'); // still waiting for the new chapter
      previous.resolve(pagesFor('c1', 3));
      await waitFor(() => lastFrame().includes(`rendered-c1-${target}`) && mocks.setProgress.mock.calls.length >= 2);
      expect(mocks.setProgress.mock.calls.map(([, entry]) => [entry.chapterId, entry.page]))
        .toEqual([['c2', 0], ['c1', target]]);
    } finally { unmount(); }
  });

  it('renders the next chapter\'s first page from a last page and reuses it on arrival', async () => {
    mocks.getPages.mockImplementation(async (chapterId) => pagesFor(chapterId, 2));
    const { lastFrame, stdin, unmount } = renderReader({ ...twoChapters, startPage: 1 });
    try {
      await waitFor(() => lastFrame().includes('rendered-c1-1'));
      await waitFor(() => mocks.renderInline.mock.calls.some(([buf]) => buf.toString() === 'c2-0'));
      // A prefetch is not a visit: progress and read-sync still belong to c1.
      expect(mocks.setProgress.mock.calls.every(([, entry]) => entry.chapterId === 'c1')).toBe(true);

      stdin.write('l');
      await waitFor(() => lastFrame().includes('rendered-c2-0'));
      await waitFor(() => mocks.setProgress.mock.calls.some(([, entry]) => entry.chapterId === 'c2'));
      expect(mocks.loadPageBuffer.mock.calls.filter(([d]) => d.id === 'c2-0')).toHaveLength(1);
      expect(mocks.renderInline.mock.calls.filter(([buf]) => buf.toString() === 'c2-0')).toHaveLength(1);
    } finally {
      unmount();
    }
  });

  it('waits for the last page before touching the next chapter', async () => {
    mocks.getPages.mockImplementation(async (chapterId) => pagesFor(chapterId, 2));
    const { lastFrame, unmount } = renderReader(twoChapters);
    try {
      await waitFor(() => lastFrame().includes('rendered-c1-0'));
      await waitFor(() => mocks.renderInline.mock.calls.some(([buf]) => buf.toString() === 'c1-1'));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(mocks.getPages.mock.calls.map(([id]) => id)).toEqual(['c1']);
    } finally {
      unmount();
    }
  });

  it('ignores a next chapter that fails to load', async () => {
    mocks.getPages.mockImplementation(async (chapterId) => {
      if (chapterId === 'c2') throw new Error('c2 is unavailable');
      return pagesFor(chapterId, 1);
    });
    const { lastFrame, unmount } = renderReader(twoChapters);
    try {
      await waitFor(() => lastFrame().includes('rendered-c1-0'));
      await waitFor(() => mocks.getPages.mock.calls.some(([id]) => id === 'c2'));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(lastFrame()).toContain('rendered-c1-0');
      expect(lastFrame()).not.toContain('c2 is unavailable');
    } finally {
      unmount();
    }
  });
});
