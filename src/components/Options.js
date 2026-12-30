import { useState } from 'react';
import { Box, Text } from 'ink';
import { useUI } from '../ui-context.js';
import { getInkViewport, isInkViewportUsable } from '../lib/layout.js';
import { displayWidth, truncateWidth, sanitizeTerminalText, wrapLines } from '../lib/text.js';
import { Header, KeyHints, ResizeHint } from './ui.js';
import { List } from './List.js';

const defaultHints = [['@select', 'choose'], ['@back', 'back'], ['@move', 'move'], ['@help', 'help']];

// One shared layout for the home, settings and binding menus. A short pane
// always has space for a selection, even when its footer has to shrink.
export function Options({ title, subtitle, items, select, hints = defaultHints, onHighlight, note, active = true }) {
  const ui = useUI();
  const { rows, cols } = getInkViewport(ui.dimensions);
  const [index, setIndex] = useState(() => Math.max(0, items.findIndex(i => i.id === ui.view?.optionId)));
  if (!isInkViewportUsable({ rows, cols })) return <ResizeHint />;
  const compact = rows < 12;
  const detail = note || items[index]?.detail || subtitle;
  // Reserve a stable height as the selection moves. A split often has
  // plenty of rows but too few columns for a one-line explanation.
  const detailRows = rows < 6 ? 0 : cols < 64 && rows >= 7 ? 2 : 1;
  const lines = wrapLines([detail || ' '], cols);
  if (detailRows && lines.length > detailRows) {
    lines[detailRows - 1] = truncateWidth(lines.slice(detailRows - 1).join(' '), cols);
  }
  const remaining = rows - (compact ? 2 : 4) - detailRows;
  const showPosition = remaining > 1 && remaining < items.length;
  return (
    <Box width={cols} flexDirection="column">
      <Header title={!detailRows && note ? note : title} compact />
      {detailRows > 0 && (
        <Box height={detailRows} flexDirection="column" marginBottom={compact ? 0 : 1}>
          {lines.slice(0, detailRows).map((line, i) =>
            <Text key={i} dimColor wrap="truncate-end">{line || ' '}</Text>)}
        </Box>
      )}
      <List isActive={active} items={items} height={remaining - Number(showPosition)} showPosition={showPosition}
        initialIndex={index} onSelect={item => {
          ui.remember?.({ optionId: item.id });
          select(item);
        }} onHighlight={(it, i) => { setIndex(i); onHighlight?.(it, i); }}
        renderItem={(item, active) => {
          const label = sanitizeTerminalText(item.label);
          const value = sanitizeTerminalText(item.value || item.hint || '');
          const valueWidth = Math.min(displayWidth(value), Math.max(Math.floor(cols / 2), cols - 3 - displayWidth(label)));
          const left = truncateWidth(label, cols - 2 - (value ? valueWidth + 1 : 0));
          return (
            <Box key={item.id} justifyContent="space-between">
              <Text wrap="truncate-end" inverse={active} color={item.danger ? 'redBright' : active ? 'cyanBright' : undefined}>
                {active ? '› ' : '  '}{left}
              </Text>
              {value && <Text dimColor={!active} color={active ? 'cyanBright' : undefined}
                wrap="truncate-end">{truncateWidth(value, valueWidth)}</Text>}
            </Box>
          );
        }} />
      <KeyHints hints={hints === defaultHints && cols < 48 ? hints.slice(0, 2) : hints} compact={compact} />
    </Box>
  );
}
