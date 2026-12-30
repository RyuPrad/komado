import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Text, useInput, useStdin, useStdout } from 'ink';
import { createKeyTokenizer } from '../lib/keys.js';
import { displayWidth, sanitizeTerminalText, splitGraphemes as split, truncateWidth } from '../lib/text.js';

const commands = new Map([
  ['\x7f', 'backspace'], ['\b', 'backspace'], ['\x1b[3~', 'delete'],
  ['\x1b[D', 'left'], ['\x1bOD', 'left'], ['\x1b[C', 'right'], ['\x1bOC', 'right'],
  ...['\x1b[H', '\x1bOH', '\x1b[1~', '\x1b[7~', '\x01'].map(key => [key, 'home']),
  ...['\x1b[F', '\x1bOF', '\x1b[4~', '\x1b[8~', '\x05'].map(key => [key, 'end']),
]);

// Cursor positions count grapheme clusters, so a combining sequence, a flag,
// or a joined emoji moves and deletes as one visible character.
export function editText(value, position, tokens) {
  let chars = split(value);
  let cursor = Math.min(chars.length, position);
  let pending = '';
  function insert() {
    if (!pending) return;
    const prefix = chars.slice(0, cursor).join('') + pending;
    chars = split(prefix + chars.slice(cursor).join(''));
    cursor = split(prefix).length;
    pending = '';
  }
  for (const token of tokens) {
    const command = commands.get(token);
    if (!command) {
      // Ignore control keys and unrecognized escape sequences. A paste is
      // text, never an implicit form submission.
      if (token.length === 1 && sanitizeTerminalText(token) === token) pending += token;
      continue;
    }
    insert();
    if (command === 'home') cursor = 0;
    if (command === 'end') cursor = chars.length;
    if (command === 'left') cursor = Math.max(0, cursor - 1);
    if (command === 'right') cursor = Math.min(chars.length, cursor + 1);
    if (command === 'backspace' && cursor > 0) chars.splice(--cursor, 1);
    if (command === 'delete') chars.splice(cursor, 1);
  }
  insert();
  return { value: chars.join(''), cursor };
}

// Clip by whole graphemes using the same cell-width rules as Ink. Leave
// one cell for the insertion cursor at the end, even after a large paste.
export function fieldWindow(chars, cursor, width) {
  const mark = chars[cursor] || ' ';
  let left = cursor;
  let space = width - displayWidth(mark);
  if (space < 0) return { before: '', mark: ' ', after: '' };
  while (left && displayWidth(chars[left - 1]) <= space) space -= displayWidth(chars[--left]);
  let right = cursor + 1;
  while (right < chars.length && displayWidth(chars[right]) <= space) space -= displayWidth(chars[right++]);
  return { before: chars.slice(left, cursor).join(''), mark, after: chars.slice(cursor + 1, right).join('') };
}

const nextField = new Set(['\t', '\x1b[B', '\x1bOB']);
const prevField = new Set(['\x1b[Z', '\x1b[A', '\x1bOA']);
const fieldStep = token => nextField.has(token) ? 1 : prevField.has(token) ? -1 : 0;
const pasteStart = '\x1b[200~';
const pasteEnd = '\x1b[201~';

// Keep editing and Escape on the same decoder. Ink's useInput would
// otherwise cancel a form on the first byte of a fragmented arrow key.
export default function TextInput({
  value, onChange, onSubmit, onEscape, onField, onInvalidPaste,
  focus = true, placeholder = '', mask, width = 80,
}) {
  const { stdin } = useStdin();
  const { stdout } = useStdout();
  const [caret, setCaret] = useState(Infinity);
  const latest = useRef(null);
  const paste = useRef(null);
  const protectPaste = !!onInvalidPaste;
  // Let Ink batch submission with the resulting route or selection changes.
  useInput((_input, key) => {
    if (key.return && !paste.current) onSubmit?.(latest.current.value);
  }, { isActive: focus });
  useLayoutEffect(() => {
    latest.current = { value, cursor: caret, onChange, onEscape, onField, onInvalidPaste };
  });
  useEffect(() => {
    if (!focus) return;
    let active = true;
    const decoder = createKeyTokenizer(tokens => {
      const current = latest.current;
      // Escape must still work if a paste was interrupted before its end marker.
      if (tokens.length === 1 && tokens[0] === '\x1b') {
        paste.current = null;
        return current.onEscape?.();
      }
      // Bracketed paste can span several stdin writes, including a standalone
      // Enter. Never render part of a multi-field paste in a visible login field.
      const bracketed = paste.current !== null || tokens.includes(pasteStart);
      if (bracketed) {
        paste.current ??= [];
        for (const token of tokens) {
          if (token !== pasteStart && token !== pasteEnd) paste.current.push(token);
        }
        if (tokens.lastIndexOf(pasteEnd) <= tokens.lastIndexOf(pasteStart)) return;
        tokens = paste.current;
        paste.current = null;
      }
      if (!bracketed && tokens.length === 1) {
        const [token] = tokens;
        const step = fieldStep(token);
        if (step) return current.onField?.(step);
        if (token === '\r') return;
      }
      if (protectPaste && tokens.some(token => fieldStep(token) || /[\r\n\u0085\u2028\u2029]/.test(token)
          || (bracketed && (token.length !== 1 || sanitizeTerminalText(token) !== token)))) {
        current.onInvalidPaste();
        return;
      }
      const next = editText(current.value, current.cursor, tokens);
      latest.current = { ...current, ...next };
      setCaret(next.cursor);
      if (current.value !== next.value) current.onChange(next.value);
    });
    const read = chunk => decoder.push(chunk.toString());
    if (protectPaste && stdout.isTTY) stdout.write('\x1b[?2004h');
    // A key that opens or focuses the field must not also be inserted
    // when the same stdin write finishes dispatching on the next listener.
    queueMicrotask(() => { if (active) stdin.on('data', read); });
    return () => {
      active = false;
      stdin.off('data', read);
      decoder.close();
      paste.current = null;
      if (protectPaste && stdout.isTTY) stdout.write('\x1b[?2004l');
    };
  }, [focus, stdin, stdout, protectPaste]);

  const chars = split(value).map(c => mask || sanitizeTerminalText(c));
  if (!chars.length && placeholder) return <Text dimColor>{truncateWidth(placeholder, width)}</Text>;
  if (!focus) {
    const { mark, after } = fieldWindow(chars, 0, width);
    return <Text wrap="truncate-end">{mark + after}</Text>;
  }
  const { before, mark, after } = fieldWindow(chars, Math.min(caret, chars.length), width);
  return <Text wrap="truncate-end">{before}<Text inverse>{mark}</Text>{after}</Text>;
}
