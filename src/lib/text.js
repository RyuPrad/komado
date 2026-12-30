import stringWidth from 'string-width';

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
export const splitGraphemes = value => Array.from(graphemes.segment(value), part => part.segment);

export function truncate(str, max) {
  const s = String(str ?? '');
  if (max <= 1 || s.length <= max) return s;
  return s.slice(0, Math.max(1, max - 1)) + '…';
}

// Metadata belongs on one terminal row. Keep source values intact and remove
// control bytes only at display boundaries, before measuring or truncating.
export function sanitizeTerminalText(str) {
  // eslint-disable-next-line no-control-regex
  return String(str ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ');
}

// Use the same width rules as Ink for flags, modifiers and joined emoji.
// ASCII dominates status bar redraws, so skip segmentation in that case.
const ascii = /^[ -~]*$/;
export function displayWidth(str) {
  const s = String(str ?? '');
  return ascii.test(s) ? s.length : stringWidth(s);
}

export function truncateWidth(str, max) {
  const s = String(str ?? '');
  if (displayWidth(s) <= max) return s;
  if (max <= 1) return max === 1 ? '…' : '';
  if (ascii.test(s)) return s.slice(0, max - 1) + '…';
  let out = '';
  let remaining = max - 1;
  for (const { segment } of graphemes.segment(s)) {
    remaining -= displayWidth(segment);
    if (remaining < 0) break;
    out += segment;
  }
  return out + '…';
}

// Compact relative time ("3h ago") in LOCAL time, anchored to now.
export function relativeTime(ts) {
  if (!ts) return '';
  const diff = Date.now() - ts;
  const mins = Math.round(diff / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.round(hrs / 24);
  return `${days}d ago`;
}

export function wrapLines(text, width) {
  const lines = [];
  for (const paragraph of text) {
    let line = '';
    for (const c of splitGraphemes(sanitizeTerminalText(paragraph))) {
      if (displayWidth(line + c) > width) {
        const pos = line.lastIndexOf(' ');
        if (pos > 0 && c !== ' ') {
          lines.push(line.slice(0, pos));
          line = line.slice(pos + 1);
        } else {
          lines.push(line);
          line = '';
        }
      }
      if (line || c !== ' ') line += c;
    }
    lines.push(line);
  }
  return lines;
}
