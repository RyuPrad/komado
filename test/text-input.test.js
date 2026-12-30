import { useState } from 'react';
import { render } from 'ink-testing-library';
import { describe, expect, it, vi } from 'vitest';
import stringWidth from 'string-width';
import { tokenizeKeys } from '../src/lib/keys.js';
import TextInput, { editText, fieldWindow } from '../src/components/TextInput.js';

const edit = (text, cursor, bytes) => editText(text, cursor, tokenizeKeys(bytes));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

describe('form editing', () => {
  it.each(['😀', '👍🏽', 'e\u0301', '👨‍👩‍👧‍👦', '🇨🇦', '🏳️‍🌈', '錬'])('treats %s as one grapheme', char => {
    const value = 'a' + char + 'x';
    expect(edit(value, 3, '\x7f\x7f')).toEqual({ value: 'a', cursor: 1 });
    expect(edit(value, 3, '\x1b[D\x1b[D\x1b[3~')).toEqual({ value: 'ax', cursor: 1 });
    expect(edit(value, 0, '\x1b[C\x1b[CX')).toEqual({ value: 'a' + char + 'Xx', cursor: 3 });
    expect(edit('', 0, value)).toEqual({ value, cursor: 3 });
  });

  it('joins a modifier typed separately and accepts batched navigation and removal', () => {
    expect(edit('ok', 2, '\x1b😀')).toEqual({ value: 'ok', cursor: 2 });
    expect(edit('a👍', 2, '🏽x\x7f\x7f')).toEqual({ value: 'a', cursor: 1 });
    expect(edit('abc', 3, '\x1b[Dx\x1b[3~')).toEqual({ value: 'abx', cursor: 3 });
    expect(edit('abc', 3, '\x1b[H\x1b[3~')).toEqual({ value: 'bc', cursor: 0 });
    expect(edit('abc', 2, '\x1bOHx\x1bOFy')).toEqual({ value: 'xabcy', cursor: 5 });
    expect(edit('abc', 2, '\x01\b\x05\x1b[3~')).toEqual({ value: 'abc', cursor: 3 });
  });

  it('follows both ends of a long field, reserving the caret and clipping whole glyphs', () => {
    const chars = ['頭', '👩‍💻', 'é', ...Array(120).fill('x'), '👍🏽', 'Z'];
    expect(fieldWindow(chars, chars.length, 4)).toEqual({ before: '👍🏽Z', mark: ' ', after: '' });
    expect(fieldWindow(chars, 0, 5)).toEqual({ before: '', mark: '頭', after: '👩‍💻é' });
    for (const width of [1, 2, 4, 8, 20, 57]) {
      for (let cursor = 0; cursor <= chars.length; cursor++) {
        const { before, mark, after } = fieldWindow(chars, cursor, width);
        expect(stringWidth(before + mark + after)).toBeLessThanOrEqual(width);
        if (width >= 2) expect(mark).toBe(chars[cursor] || ' ');
      }
    }
  });

  it('waits for a fragmented escape sequence and cancels only on standalone Escape', async () => {
    const cancel = vi.fn();
    const field = vi.fn();
    const submit = vi.fn();
    function Form() {
      const [value, setValue] = useState('ac');
      return <TextInput value={value} onChange={setValue} onSubmit={submit} onEscape={cancel} onField={field} />;
    }
    const view = render(<Form />);
    try {
      await sleep(30);
      for (const chunk of ['\x1b', '[', 'D', 'b', '\x1b', 'O', 'A', '\r']) view.stdin.write(chunk);
      await vi.waitFor(() => expect(submit).toHaveBeenCalledWith('abc'));
      expect(field).toHaveBeenCalledExactlyOnceWith(-1);
      expect(cancel).not.toHaveBeenCalled();
      view.stdin.write('\x1b');
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
    } finally { view.unmount(); }
  });

  it.each([true, false])('submits the edited graphemes exactly (masked = %s)', async masked => {
    const submit = vi.fn();
    function Form() {
      const [value, setValue] = useState('');
      return <TextInput width={6} mask={masked ? '*' : undefined} value={value} onChange={setValue} onSubmit={submit} />;
    }
    const view = render(<Form />);
    try {
      await sleep(30);
      view.stdin.write('a😀b');
      await sleep(25);
      expect(view.lastFrame()).toContain(masked ? '***' : 'a😀b');
      if (masked) expect(view.lastFrame()).not.toContain('😀');
      for (const key of ['\x7f', '\x7f', '\r']) {
        view.stdin.write(key);
        await sleep(15);
      }
      expect(submit).toHaveBeenCalledWith('a');
    } finally { view.unmount(); }
  });
});
