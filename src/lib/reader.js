import { helpLines, keyLabel } from './shortcuts.js';
import { sanitizeTerminalText, truncateWidth, wrapLines } from './text.js';

// Use the file revision or the image identity, never a short-lived server URL.
export function pageRenderId(chapterId, index, descriptor) {
  return `${chapterId}:${index}:${descriptor?.revision ?? descriptor?.cacheKey ?? ''}`;
}

// A previous-page turn at the chapter boundary targets the final descriptor,
// which is unknown until *that chapter's* page list has arrived. Explicit
// chapter jumps always request page zero, even when moving backwards.
export function resolvePageIndex(requested, count) {
  const last = Math.max(0, count - 1);
  if (requested === null) return last;
  return Number.isSafeInteger(requested) ? Math.max(0, Math.min(requested, last)) : 0;
}

// Preserve the top of the artwork across width changes. Keep the original
// anchor even when an intermediate viewport fits the entire page.
export function scrollAnchor(top, length, max) {
  return { fraction: length > 0 ? top / length : 0, bottom: max > 0 && top >= max };
}

export function anchoredTop(anchor, length, max) {
  if (anchor?.bottom) return max;
  return Math.min(max, Math.round((anchor?.fraction || 0) * length));
}

// 1002 adds motion while a button is down so dragging away and back still
// cancels the press. No hover tracking. Wheel-only mode retains 1000.
export function readerMouse(config) {
  const enabled = process.env.KOMADO_NO_MOUSE !== '1';
  const click = enabled && config.clickToAdvance !== false;
  const wheel = enabled && config.wheelScroll !== false;
  const mode = click ? '1002' : '1000';
  let pressed = null;
  return {
    start: click || wheel ? `\x1b[?${mode}h\x1b[?1006h` : '',
    stop: click || wheel ? `\x1b[?1006l\x1b[?${mode}l` : '',
    cancel() { pressed = null; },
    // SGR coordinates are 1-based. Only a matched, unmodified left-button
    // release in the same cell advances. Other input cancels a pending click.
    read(token, area) {
      const previous = pressed;
      pressed = null;
      // eslint-disable-next-line no-control-regex
      const match = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/.exec(token);
      if (!match) return null;
      const [, button, x, y, edge] = match;
      const code = Number(button);
      if (wheel && edge === 'M' && (code & ~28) === 64) return 'wheelUp';
      if (wheel && edge === 'M' && (code & ~28) === 65) return 'wheelDown';
      if (!click || code !== 0 || !area || x < area.left || x > area.right
          || y < area.top || y > area.bottom) return null;
      if (edge === 'M') pressed = { x, y };
      else if (previous?.x === x && previous.y === y) return 'nextPage';
      return null;
    },
  };
}

// Same content and scrolling in the Ink and pixel readers. Bound all external
// text before it reaches either terminal renderer, including monitor output.
export function readerPanel(kind, scope, cfg, snapshot, cols, rows, offset) {
  const label = (action) => keyLabel(action, cfg, scope);
  const alerts = kind === 'alerts';
  const empty = snapshot?.unavailable ? ['Cannot listen. Check the cache folder and its permissions.']
    : snapshot ? ['No alerts yet. Check Settings > Notifications for alert preferences.'] : [
    'Open Settings > Companion setup to connect your agents.',
    'Run komado companion in a separate pane to see alerts here.',
  ];
  const content = alerts ? (snapshot?.alerts?.length ? snapshot.alerts : empty) : helpLines(scope, cfg);
  const lines = wrapLines(content, cols);
  const height = Math.max(1, rows - 2);
  const max = Math.max(0, lines.length - height);
  const start = Math.min(max, offset);
  const clip = (s) => truncateWidth(sanitizeTerminalText(s), cols);
  const range = max ? `  ${start + 1}-${start + height}/${lines.length}` : '';
  const scroll = max ? `  ${label('scrollUp')}/${label('scrollDown')} scroll` : '';
  return {
    title: clip((alerts ? 'Agent alerts' : 'Reader shortcuts') + range),
    lines: lines.slice(start, start + height),
    footer: clip(`${label('back')} close${scroll}`),
    start, max, height,
  };
}

export function panelOffset(action, { start, max, height }) {
  const offsets = {
    scrollUp: start - 1, scrollDown: start + 1,
    wheelUp: start - 3, wheelDown: start + 3,
    pageUp: start - height, pageDown: start + height,
    readThrough: start + height, top: 0, bottom: max,
  };
  return Math.max(0, Math.min(max, offsets[action] ?? start));
}
