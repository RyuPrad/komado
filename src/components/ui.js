import { useState, useEffect, useContext } from 'react';
import { Box, Text } from 'ink';
import { keyLabel } from '../lib/shortcuts.js';
import { UIContext } from '../ui-context.js';
import { sanitizeTerminalText } from '../lib/text.js';

const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

// Hand-rolled spinner - dependency-light, matching your preference for not
// pulling a package for something this small.
export function Spinner({ label = 'Loading' }) {
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setFrame((f) => (f + 1) % FRAMES.length), 80);
    return () => clearInterval(t);
  }, []);
  return <Text color="cyan" wrap="truncate-end">{`${FRAMES[frame]} ${sanitizeTerminalText(label)}…`}</Text>;
}

export function Header({ title, subtitle, compact = false }) {
  return (
    <Box flexDirection="column" marginBottom={compact ? 0 : 1}>
      <Text color="magentaBright" bold wrap="truncate-end">{sanitizeTerminalText(title)}</Text>
      {subtitle && !compact ? <Text dimColor wrap="truncate-end">{sanitizeTerminalText(subtitle)}</Text> : null}
    </Box>
  );
}

export function ErrorView({ error }) {
  return (
    <Box flexDirection="column">
      <Text color="red" bold wrap="truncate-end">{`✖ ${sanitizeTerminalText(error?.message || 'Something went wrong')}`}</Text>
      {error?.statusCode ? <Text dimColor>{`status ${error.statusCode}`}</Text> : null}
    </Box>
  );
}

// Footer key legend. `hints` is an array of [key, label] pairs.
export function KeyHints({ hints = [], compact = false }) {
  const ui = useContext(UIContext);
  const label = key => {
    if (key === '@move') return ['up', 'down'].map(id => keyLabel(id, ui?.config, ui?.scope, true)).join('/');
    if (key.startsWith('@')) return keyLabel(key.slice(1), ui?.config, ui?.scope, true) || key;
    return key;
  };
  return (
    <Box marginTop={compact ? 0 : 1}>
      <Text dimColor wrap="truncate-end">{hints.map(([k, l]) => `${sanitizeTerminalText(label(k))} ${sanitizeTerminalText(l)}`).join('   ')}</Text>
    </Box>
  );
}

export function ResizeHint() {
  const ui = useContext(UIContext);
  return <Text dimColor wrap="truncate-end">Resize terminal to continue. {keyLabel('back', ui?.config)} goes back.</Text>;
}
