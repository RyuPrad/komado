import { useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { actionFor, helpLines, inkKey, keyLabel } from '../../lib/shortcuts.js';
import { getInkViewport } from '../../lib/layout.js';
import { wrapLines } from '../../lib/text.js';
import { launchSettings } from '../../companion/integrations.js';
import { useUI, useCompanionStatus } from '../../ui-context.js';

function controls(terminal) {
  switch (terminal) {
    case 'kitty': return 'Ctrl+Shift+R to resize. Ctrl+Shift+[ or ] to switch windows.';
    case 'wezterm': return 'Ctrl+Alt+Shift+arrows to resize. Ctrl+Shift+arrows to change panes.';
    case 'tmux': return 'Prefix then Ctrl+arrows to resize. Prefix then arrows to switch panes.';
    case 'windows-terminal': return 'Alt+Shift+arrows to resize. Alt+arrows to switch panes.';
    default: return 'Use your terminal’s pane controls to switch focus or resize.';
  }
}

function guidePages(cfg, { terminal, shortcut }) {
  const menu = id => keyLabel(id, cfg, 'home', true);
  const read = id => keyLabel(id, cfg, 'pixel', true);
  const mouse = process.env.KOMADO_NO_MOUSE !== '1';
  const click = cfg.clickToAdvance && mouse ? 'Click anywhere in the page to advance, even halfway down. ' : '';
  const wheel = cfg.wheelScroll && mouse ? 'the wheel or ' : '';
  const launch = terminal === 'manual' ? 'Run komado companion in a new pane.'
    : `After setup, press ${shortcut} in the agent pane.`;
  return [
    ['Find a manga',
      `Use ${menu('up')} and ${menu('down')} to move. Press ${menu('select')} to choose a title, then a chapter.`,
      'Search MangaDex by title or browse Popular. No account needed.',
      'Have your own files? Add a folder in Settings > Library, then open Local library.'],
    ['Read at your pace',
      `${read('prevPage')} and ${read('nextPage')} turn pages. ${read('fit')} switches between width and whole page.`,
      `${click}Scroll with ${wheel}${read('scrollUp')} and ${read('scrollDown')}. Change mouse options in Settings > Reading.`,
      `Use ${read('back')} to leave the reader. Continue reading remembers your page.`],
    ['Read alongside an agent',
      'In Settings > Companion setup, review the terminal shortcut and agent hooks. Approve the setup, then review new hooks in your agent.',
      launch, controls(terminal),
      `${menu('alerts')} opens alerts. Reply or approve in the agent pane. Use ${menu('help')} for help and Settings > Keyboard shortcuts to change keys.`],
  ];
}

// Keep the underlying browser mounted, so closing help preserves selection,
// partially loaded results and scroll position.
export function Guide({ mode, scope, close }) {
  const { config: cfg, dimensions } = useUI();
  const { rows, cols } = getInkViewport(dimensions);
  const [index, setIndex] = useState(0);
  const [offset, setOffset] = useState(0);
  const { snapshot, hint } = useCompanionStatus();
  const [launch] = useState(() => launchSettings(cfg));
  const sections = guidePages(cfg, launch);
  const keys = ['Keyboard shortcuts', ...helpLines(scope, cfg)];
  if (mode === 'help') sections.unshift(keys);
  else if (mode === 'guide') sections.push(keys);
  else if (mode === 'alerts') {
    const message = hint || (cfg.agentBadge ? 'No alerts yet. Working sessions appear in the badge.' : 'No alerts yet. The badge is off.');
    sections.splice(0, sections.length, ['Agent alerts', ...(snapshot?.alerts?.length ? snapshot.alerts : [message])]);
  }
  const [title, ...body] = sections[index];
  const lines = wrapLines(body, cols);
  const available = Math.max(1, rows - 2);
  const max = Math.max(0, lines.length - available);
  const start = Math.min(offset, max);
  const label = id => keyLabel(id, cfg, 'home', true);
  useInput((input, key) => {
    const action = actionFor('home', inkKey(input, key), cfg);
    if (['back', 'help', 'quit'].includes(action) || (action === 'alerts' && mode === 'alerts')) return close();
    if (action === 'down') setOffset(Math.min(start + 1, max));
    if (action === 'up') setOffset(Math.max(0, start - 1));
    if (action === 'prevList' || (!action && key.leftArrow)) {
      if (start) setOffset(Math.max(start - available, 0));
      else setIndex(Math.max(0, index - 1));
    } else if (action === 'select' || action === 'nextList' || (!action && key.rightArrow)) {
      if (start < max) setOffset(Math.min(max, start + available));
      else if (index + 1 === sections.length) close();
      else { setOffset(0); setIndex(index + 1); }
    }
  });
  const more = start < max || index + 1 < sections.length;
  return (
    <Box flexDirection="column" width={cols}>
      <Text color="cyanBright" bold wrap="truncate-end">
        {mode === 'welcome' && 'Welcome to Komado  '}
        {sections.length > 1 && `${index + 1}/${sections.length}  `}{title}
      </Text>
      <Box flexDirection="column" height={available} overflow="hidden">
        {lines.slice(start, start + available).map((line, i) =>
          <Text key={i} wrap="truncate-end">{line || ' '}</Text>)}
      </Box>
      <Text dimColor wrap="truncate-end">
        {`${label('select')} ${more ? 'next' : 'done'}   ${label('back')} ${mode === 'welcome' ? 'skip' : 'close'}   ${label('prevList')} previous`}
      </Text>
    </Box>
  );
}
