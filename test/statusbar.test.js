import { describe, it, expect } from 'vitest';
import { renderStatusBar, hintLine } from '../src/render/statusbar.js';
import { displayWidth, truncateWidth, sanitizeTerminalText } from '../src/lib/text.js';

// eslint-disable-next-line no-control-regex
const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

const HINTS = [
  { keys: 'a/d', label: 'page' },
  { keys: 'j/k', label: 'pan' },
  { keys: 'n/p', label: 'chapter' },
  { keys: 'f', label: 'fit', active: false },
  { keys: 'q', label: 'back' },
];
const bar = (over = {}) => renderStatusBar({
  cols: 120,
  title: 'Berserk',
  info: 'Ch. 0.01 (Vol. 1) - The Black Swordsman',
  page: '11/94',
  hints: HINTS,
  ...over,
});

describe('displayWidth / truncateWidth', () => {
  it('counts CJK as 2 cells, combining marks as 0', () => {
    expect(displayWidth('abc')).toBe(3);
    expect(displayWidth('ベルセルク')).toBe(10);
    expect(displayWidth('é')).toBe(1);
  });

  it('truncates by cells without splitting a wide glyph', () => {
    expect(truncateWidth('abcdef', 6)).toBe('abcdef');
    expect(truncateWidth('abcdef', 4)).toBe('abc…');
    expect(truncateWidth('ベルセルク', 5)).toBe('ベル…');
    expect(truncateWidth('ベルセルク', 4)).toBe('ベ…'); // ル won't fit in 3 cells
  });
});

describe('sanitizeTerminalText', () => {
  it('normalizes controls and line separators without changing Unicode text', () => {
    expect(sanitizeTerminalText('Volume\n\t\r1\x00\x7f\x90bonus\u2028\u2029ベルセルク é'))
      .toBe('Volume 1 bonus ベルセルク é');
    expect(sanitizeTerminalText(undefined)).toBe('');
  });
});

describe('renderStatusBar', () => {
  it('always renders exactly cols display cells', () => {
    for (const cols of [20, 34, 60, 120, 200]) {
      for (const title of ['Berserk', 'ベルセルク・非常に長いタイトルのマンガ']) {
        const out = bar({ cols, title });
        expect(displayWidth(plain(out))).toBe(cols);
      }
    }
  });

  it('shows title, chapter info, hints and page when wide', () => {
    const p = plain(bar());
    expect(p).toContain(' Berserk ');
    expect(p).toContain('The Black Swordsman');
    expect(p).toContain('a/d page');
    expect(p).toContain('q back');
    expect(p).toContain(' 11/94 ');
  });

  it('reserves space for a sanitized badge without displacing the page number', () => {
    for (const cols of [20, 32, 54, 80, 120]) {
      const output = bar({ cols, title: '日本語', badge: 'Claude\n#abcd approve? +1', tone: 'attention' });
      const text = plain(output);
      expect(displayWidth(text)).toBe(cols);
      expect(text).toContain('Claud');
      expect(text.endsWith(' 11/94 ')).toBe(true);
      expect(text).not.toContain('\n');
      expect(output).toContain('48;5;221');
    }
  });

  it('retains help and alerts when a long title leaves no space for the full legend', () => {
    const text = plain(bar({
      cols: 64, title: '漫画'.repeat(20), badge: 'Claude #abcd done',
      hints: [...HINTS, { keys: 'i', label: 'alerts', essential: true }, { keys: '?', label: 'help', essential: true }],
    }));
    expect(displayWidth(text)).toBe(64);
    expect(text).toContain('i alerts  ? help');
    expect(text).not.toContain('a/d');
    expect(text).toContain('Claude #abcd done');
  });

  it('truncates the chapter info before touching hints', () => {
    const p = plain(bar({ cols: 75 }));
    expect(p).toContain('…');
    expect(p).toContain('a/d');
    expect(p).toContain(' 11/94 ');
  });

  it('drops hints (never the page chip) when narrow', () => {
    const p = plain(bar({ cols: 30 }));
    expect(p).not.toContain('a/d');
    expect(p).toContain(' 11/94 ');
    expect(p).toContain('Berserk');
  });

  it('truncates the title as a last resort', () => {
    const p = plain(bar({ cols: 20, title: 'A very long manga title' }));
    expect(displayWidth(p)).toBe(20);
    expect(p).toContain('…');
    expect(p).toContain(' 11/94 ');
  });

  it('lights the fit hint up as a chip only when active', () => {
    expect(bar()).not.toContain('48;5;109');
    const lit = bar({ hints: HINTS.map((h) => (h.keys === 'f' ? { ...h, active: true } : h)) });
    expect(lit).toContain('48;5;109');
    expect(plain(lit)).toContain(' f fit ');
  });

  it('emits pure ASCII chrome for ASCII input (bitmap-font terminals)', () => {
    const out = bar({ title: 'Berserk', info: 'Ch. 1 - Intro' });
    // eslint-disable-next-line no-control-regex
    expect(/^[\x20-\x7e\x1b]*$/.test(out)).toBe(true);
  });

  it('survives the loading state (page total unknown)', () => {
    const p = plain(bar({ page: '1/?' }));
    expect(p).toContain(' 1/? ');
    expect(displayWidth(p)).toBe(120);
  });

  it('keeps external controls out of the fixed-row status bar', () => {
    const p = plain(bar({
      title: 'Volume\n\t1\x1b[2J',
      info: 'Ch.\r\n1\x90title',
      page: '1/2\u2028',
      hints: [{ keys: 'q\x1b', label: 'back\x9b' }],
    }));
    expect(displayWidth(p)).toBe(120);
    // eslint-disable-next-line no-control-regex
    expect(p).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/);
    expect(p).toContain('Volume 1 [2J');
  });
});

describe('hintLine', () => {
  it('renders bold keys and dim labels with a trailing reset', () => {
    const out = hintLine([{ keys: 'n/p', label: 'chapter' }, { keys: 'q', label: 'back' }]);
    expect(plain(out)).toBe('n/p chapter  q back');
    expect(out).toContain('\x1b[0;1mn/p');
    expect(out).toContain('\x1b[0;2m chapter');
    expect(out.endsWith('\x1b[0m')).toBe(true);
  });

  it('sanitizes hint text while retaining its own style sequences', () => {
    expect(plain(hintLine([{ keys: 'q\n', label: 'back\x1b' }]))).toBe('q  back ');
  });
});

it.each(['👍🏽', '👩‍💻', '🇨🇦'])('keeps %s intact when clipping metadata to a terminal row', glyph => {
  expect(displayWidth(glyph)).toBe(2);
  expect(truncateWidth('a' + glyph + 'xyz', 4)).toBe('a' + glyph + '…');
  expect(truncateWidth('a' + glyph + 'xyz', 3)).toBe('a…');
});
