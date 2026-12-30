import { useState, useEffect, useContext } from 'react';
import { actionFor, inkKey } from '../lib/shortcuts.js';
import { UIContext } from '../ui-context.js';
import { Box, Text, useInput } from 'ink';

// Reusable windowed, keyboard-driven list. The parent supplies `renderItem`
// (which must set a `key`) and gets `onSelect`/`onHighlight` callbacks.
// Only the active instance consumes input, so multiple lists can coexist.
export function List({
  items = [],
  onSelect,
  onHighlight,
  renderItem,
  height = 12,
  initialIndex = 0,
  showPosition = true,
  isActive = true,
  emptyText = 'Nothing here yet.',
}) {
  const ui = useContext(UIContext);
  const [index, setIndex] = useState(Math.max(0, initialIndex));
  const count = items.length;
  const windowHeight = Math.max(1, Math.floor(Number.isFinite(height) ? height : 12));
  // Clamp on read instead of in an effect, so a shrinking list can't leave the
  // selection out of range (and there's no cascading setState-in-effect).
  const selected = count ? Math.min(index, count - 1) : 0;

  // Notify the parent of the highlighted item when the selection (or list size)
  // changes. Keyed on the index + count (primitives) - NOT the `items` array,
  // whose reference changes every render in callers that rebuild it inline. If
  // `items` were a dep, a parent whose onHighlight calls setState would loop:
  // render → new items ref → effect → setState → render → … (max update depth).
  useEffect(() => {
    if (count) onHighlight?.(items[selected], selected);
    // items/onHighlight intentionally omitted; see above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, count]);

  useInput((input, key) => {
    if (!count || ui?.blocked) return;
    const action = actionFor(ui?.scope || 'home', inkKey(input, key), ui?.config);
    if (action === 'down') setIndex(Math.min(count - 1, selected + 1));
    else if (action === 'up') setIndex(Math.max(0, selected - 1));
    else if (action === 'nextList') setIndex(Math.min(count - 1, selected + windowHeight));
    else if (action === 'prevList') setIndex(Math.max(0, selected - windowHeight));
    else if (action === 'first') setIndex(0);
    else if (action === 'last') setIndex(count - 1);
    else if (action === 'select') onSelect?.(items[selected], selected);
  }, { isActive });

  if (!count) {
    return <Text dimColor wrap="truncate-end">{emptyText}</Text>;
  }

  // Vertical window centred on the selection.
  const start = Math.max(0, Math.min(selected - Math.floor(windowHeight / 2), Math.max(0, count - windowHeight)));
  const slice = items.slice(start, start + windowHeight);

  return (
    <Box flexDirection="column">
      {slice.map((item, i) => renderItem(item, start + i === selected, start + i))}
      {showPosition && count > windowHeight ? (
        <Text key="more" dimColor wrap="truncate-end">{`  · ${selected + 1}/${count} ·`}</Text>
      ) : null}
    </Box>
  );
}
