import { EventEmitter } from 'node:events';
import { stripVTControlCharacters } from 'node:util';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Box, Text, render } from 'ink';
import { UIContext } from '../src/ui-context.js';
import { ReaderScreen } from '../src/components/screens/ReaderScreen.js';
import { useStdoutDimensions } from '../src/hooks/useStdoutDimensions.js';
import { getInkViewport } from '../src/lib/layout.js';
import { displayWidth } from '../src/lib/text.js';

// Ink's native ESM dependencies do not see Vitest dependency mocks. Select its
// interactive output branch before importing Ink, including on CI workers.
const previousCI = vi.hoisted(() => {
  const previous = process.env.CI;
  process.env.CI = 'false';
  return previous;
});
afterAll(() => {
  if (previousCI === undefined) delete process.env.CI;
  else process.env.CI = previousCI;
});
const mocks = vi.hoisted(() => ({ renderInline: vi.fn(), setProgress: vi.fn() }));
vi.mock('../src/sources/index.js', () => ({
  getSource: () => ({
    getPages: async () => [{ index: 0 }],
    loadPageBuffer: async () => Buffer.from('page'),
  }),
}));
vi.mock('../src/state/store.js', () => ({
  getConfig: () => ({ renderer: 'halfblock' }),
  setProgress: (...args) => mocks.setProgress(...args),
}));
vi.mock('../src/render/image.js', () => ({
  renderInline: (...args) => mocks.renderInline(...args),
  imageSize: async () => ({ width: 40, height: 80 }),
}));
vi.mock('../src/render/detect.js', () => ({
  pickInlineBackend: () => 'halfblock', RENDERER_CYCLE: ['halfblock'],
}));

class Input extends EventEmitter {
  isTTY = true;
  data = null;
  setEncoding() {}
  setRawMode() {}
  resume() {}
  pause() {}
  ref() {}
  unref() {}
  read() {
    const data = this.data;
    this.data = null;
    return data;
  }
  write(data) {
    this.data = data;
    this.emit('readable');
    this.emit('data', data);
  }
}

async function waitFor(check) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('timed out waiting for terminal output');
}

function terminalFor(dimensions, tree) {
  const stdout = new EventEmitter();
  Object.assign(stdout, { columns: dimensions.cols, rows: dimensions.rows, isTTY: true });
  const frames = [];
  stdout.write = (value) => { frames.push(String(value)); return true; };
  const stdin = new Input();
  const stderr = new EventEmitter();
  stderr.write = () => true;
  const instance = render(tree,
    { stdout, stdin, stderr, debug: false, exitOnCtrlC: false, patchConsole: false });
  return { ...instance, stdin, stdout, frames };
}

function reader(dimensions) {
  const params = {
    sourceId: 'test', manga: { id: 'm', key: 'm', title: '日本語'.repeat(30) },
    chapters: [{ id: 'c', number: '1', title: '長いタイトル'.repeat(10) }], chapterIndex: 0,
  };
  return terminalFor(dimensions,
    <UIContext.Provider value={{ dimensions }}>
      <Box flexDirection="column" paddingX={getInkViewport(dimensions).paddingX}>
        <ReaderScreen params={params} />
      </Box>
    </UIContext.Provider>,
  );
}

function Menu({ title }) {
  const { cols } = useStdoutDimensions();
  return <Text>{title} {cols}{'\n'}{' '.repeat(cols - 5)}60%</Text>;
}

describe('Ink pane resize', () => {
  it('re-anchors and replays even an identical menu once per burst, with no clear on a normal update', async () => {
    const terminal = terminalFor({ cols: 90, rows: 44 }, <Menu title="Companion" />);
    const { stdout, frames } = terminal;
    const clear = '\x1b[2J\x1b[H';
    try {
      await waitFor(() => frames.some(chunk => chunk.includes('Companion 90')));
      for (const cols of [87, 84, 81, 78, 75, 78, 81, 84, 87, 90]) {
        stdout.columns = cols;
        stdout.emit('resize');
      }
      await waitFor(() => frames.includes(clear));
      const replay = frames.slice(frames.indexOf(clear) + 1).join('');
      expect(replay).toContain('Companion 90');
      expect(replay).toContain('60%');
      terminal.rerender(<Menu title="Advanced" />);
      await waitFor(() => frames.some(chunk => chunk.includes('Advanced 90')));
      expect(frames.filter(chunk => chunk.includes('\x1b[2J'))).toHaveLength(1);
    } finally { terminal.unmount(); terminal.cleanup(); }
  });

  it('cancels the pending screen reset when Ink hands off the terminal', async () => {
    const terminal = terminalFor({ cols: 90, rows: 44 }, <Menu title="Settings" />);
    terminal.stdout.columns = 80;
    terminal.stdout.emit('resize');
    terminal.unmount();
    terminal.cleanup();
    const mark = terminal.frames.length;
    await new Promise(resolve => setTimeout(resolve, 110));
    expect(terminal.frames.slice(mark).join('')).not.toContain('\x1b[?2026h');
    expect(terminal.stdout.listenerCount('resize')).toBe(0);
  });
});

beforeEach(() => {
  mocks.setProgress.mockReset();
  mocks.renderInline.mockReset().mockImplementation(async (_buffer, { cols }) => ({
    lines: Array.from({ length: 40 }, (_, index) => `${index % 10}${'▀'.repeat(cols - 2)}Z`), cols, rows: 40,
  }));
});

describe('cell reader terminal layout', () => {
  it('keeps the right edge and scrolls below Ink\'s full-clear threshold', async () => {
    const terminal = reader({ cols: 80, rows: 24 });
    try {
      await waitFor(() => terminal.frames.some((frame) => frame.includes('▀')));
      const initial = stripVTControlCharacters(terminal.frames.filter((frame) => frame.includes('▀')).at(-1)).trimEnd();
      expect(mocks.renderInline.mock.calls[0][1].cols).toBe(78);
      expect(initial).toContain('▀'.repeat(76) + 'Z');
      expect(initial.split('\n')).toHaveLength(23);
      expect(initial.split('\n').every((line) => displayWidth(line) <= 80)).toBe(true);
      const writes = terminal.frames.length;
      terminal.stdin.write('j');
      await waitFor(() => terminal.frames.length > writes);
      expect(terminal.frames.some((frame) => frame.includes('\x1b[2J'))).toBe(false);
    } finally {
      terminal.unmount();
      terminal.cleanup();
    }
  });

  it('uses compact chrome on short, narrow terminals', async () => {
    const terminal = reader({ cols: 16, rows: 4 });
    try {
      await waitFor(() => terminal.frames.some((frame) => frame.includes('▀')));
      const frame = stripVTControlCharacters(terminal.frames.filter((value) => value.includes('▀')).at(-1)).trimEnd();
      expect(frame.split('\n')).toHaveLength(3);
      expect(frame.split('\n').every((line) => displayWidth(line) <= 16)).toBe(true);
      const writes = terminal.frames.length;
      terminal.stdin.write(' ');
      await waitFor(() => terminal.frames.slice(writes).some((value) => value.includes(`1${'▀'.repeat(12)}Z`)));
      const scrolled = terminal.frames.length;
      terminal.stdin.write('\x1b[5~');
      await waitFor(() => terminal.frames.slice(scrolled).some((value) => value.includes(`0${'▀'.repeat(12)}Z`)));
      expect(terminal.frames.some((value) => value.includes('\x1b[2J'))).toBe(false);
    } finally {
      terminal.unmount();
      terminal.cleanup();
    }
  });

  it('shows a resize hint without rendering pages below the usable size', async () => {
    const terminal = reader({ cols: 80, rows: 3 });
    try {
      await waitFor(() => terminal.frames.some((frame) => frame.includes('Resize terminal')));
      expect(mocks.renderInline).not.toHaveBeenCalled();
      expect(mocks.setProgress).not.toHaveBeenCalled();
    } finally {
      terminal.unmount();
      terminal.cleanup();
    }
  });
});
