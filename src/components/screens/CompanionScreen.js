import { useLayoutEffect, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import TextInput from '../TextInput.js';
import { useUI } from '../../ui-context.js';
import { getInkViewport } from '../../lib/layout.js';
import { sanitizeTerminalText, wrapLines } from '../../lib/text.js';
import { inkKey } from '../../lib/shortcuts.js';
import { getConfig } from '../../state/store.js';
import { terminals, shortcutFor, launchSettings, savedShortcut } from '../../companion/integrations.js';
import { detectIntegrations, hasIntegrations, setupPreview, removalPreview, companionDiagnostics } from '../../companion/setup.js';
import { Options } from '../Options.js';
import { Header, KeyHints, ResizeHint } from '../ui.js';

// These edits affect other applications. Stage every change until the user
// sees the exact commands and files and explicitly accepts the preview.
export function CompanionScreen({ editLaunch = false }) {
  const ui = useUI();
  const { setTyping } = ui;
  const [draft, setDraft] = useState(() => {
    const cfg = getConfig();
    const detected = detectIntegrations();
    return {
      ...launchSettings(cfg, detected),
      agents: cfg.companionAgents ?? detected.agents,
      width: cfg.companionWidth,
    };
  });
  const editKey = editLaunch && draft.terminal !== 'manual';
  const [editing, setEditing] = useState(editKey ? 'shortcut' : null);
  const [value, setValue] = useState(editKey ? draft.shortcut : '');
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState('');
  const [offset, setOffset] = useState(0);
  const { cols, rows } = getInkViewport(ui.dimensions);
  const modal = Boolean(editing || preview);

  useLayoutEffect(() => {
    setTyping(modal);
    return () => setTyping(false);
  }, [modal, setTyping]);

  const patch = change => setDraft({ ...draft, ...change });
  const items = [
    { id: 'terminal', label: 'Terminal', value: draft.terminal,
      detail: draft.terminal === 'manual' ? 'Run komado companion or choose a terminal for a shortcut.' : 'Choose the terminal for your launch shortcut.' },
    ...(draft.terminal === 'manual' ? [] : [
      { id: 'shortcut', label: 'Launch shortcut', value: draft.shortcut, detail: 'Open a new reader pane beside your agent.' },
      { id: 'width', label: 'Starting width', value: draft.width + '%', detail: 'New splits only. Resize this pane in your terminal.' },
    ]),
    ...['codex', 'claude'].map(id => ({
      id, label: id === 'codex' ? 'Codex' : 'Claude Code',
      value: draft.agents.includes(id) ? 'selected' : 'excluded',
      detail: 'Select hooks for all local sessions. Review to save.',
    })),
    { id: 'setup', label: 'Review and apply setup', value: 'preview', detail: 'Preview files, then confirm with y to save.' },
    { id: 'doctor', label: 'Check connections', value: 'read-only', detail: 'Check saved shortcuts, hooks and recent listeners.' },
    ...(hasIntegrations() ? [{ id: 'remove', label: 'Remove integrations', danger: true }] : []),
  ];
  const show = (page) => { setOffset(0); setPreview(page); };
  const report = message => show({ lines: String(message).split('\n') });
  const choose = ({ id }) => {
    setError('');
    if (id === 'terminal') {
      const terminal = terminals[(terminals.indexOf(draft.terminal) % (terminals.length - 1)) + 1];
      patch({ terminal, shortcut: savedShortcut(terminal, draft.shortcut) });
    } else if (id === 'shortcut' || id === 'width') {
      setValue(id === 'width' ? String(draft.width) : draft.shortcut);
      setEditing(id);
    } else if (id === 'codex' || id === 'claude') {
      patch({ agents: draft.agents.includes(id) ? draft.agents.filter(v => v !== id) : [...draft.agents, id] });
    } else {
      try {
        if (id === 'doctor') show(companionDiagnostics());
        else show(id === 'remove' ? removalPreview() : setupPreview(draft));
      } catch (err) { report(err.message); }
    }
  };
  const submit = () => {
    try {
      if (editing === 'width') {
        if (!/^\d+$/.test(value) || Number(value) < 20 || Number(value) > 80) throw Error('Choose 20 to 80.');
        patch({ width: Number(value) });
      } else {
        patch({ shortcut: shortcutFor(draft.terminal, value.trim()) });
      }
      setError('');
      setEditing(null);
    } catch (err) { setError(err.message); }
  };

  const lines = preview ? wrapLines(preview.lines, cols) : [];
  const height = Math.max(1, rows - 2);
  const max = Math.max(0, lines.length - height);
  const start = Math.min(max, offset);
  const allowApply = preview?.changed && !preview?.blocked;
  const tooSmall = rows < 3 || cols < 8;
  const cancel = () => {
    setEditing(null);
    setPreview(null);
    setError('');
  };
  useInput((input, key) => {
    if (key.escape) cancel();
    else if (preview) {
      if (key.downArrow || key.pageDown) setOffset(Math.min(max, start + (key.pageDown ? height : 1)));
      else if (key.upArrow || key.pageUp) setOffset(Math.max(0, start - (key.pageUp ? height : 1)));
      else if (key.return && start < max) setOffset(Math.min(max, start + height));
      else if (inkKey(input, key) === 'y' && rows >= 3 && cols >= 8 && allowApply && start === max) {
        try { report(preview.apply()); } catch (err) { report(err.message); }
      } else if (key.return && !allowApply) setPreview(null);
    }
  }, { isActive: modal && (tooSmall || !editing) });
  if (tooSmall && modal) return <ResizeHint />;
  if (preview) return (
    <Box flexDirection="column" width={cols}>
      <Header title={allowApply ? 'Review changes' : 'Companion'} compact />
      <Box height={height} flexDirection="column" overflow="hidden">
        {lines.slice(start, start + height).map((line, i) =>
          <Text key={i} wrap="truncate-end">{line || ' '}</Text>)}
      </Box>
      <Text color={allowApply ? 'yellow' : 'cyan'} wrap="truncate-end">
        {start < max ? 'Enter more   Esc cancel' : allowApply ? 'y apply changes   Esc cancel' : 'Enter close'}
      </Text>
    </Box>
  );
  if (editing) return (
    <Box flexDirection="column" width={cols} height={rows} overflow="hidden">
      <Text color="cyanBright" wrap="truncate-end">{editing === 'width' ? 'Starting width (%)   20–80'
        : draft.terminal === 'tmux' ? 'Launch key, e.g. prefix+K' : 'Launch key, e.g. ctrl+alt+k'}</Text>
      <TextInput width={cols} value={value} onChange={setValue} onSubmit={submit} onEscape={cancel} />
      {error && <Text color="yellow">{sanitizeTerminalText(error)}</Text>}
      <KeyHints compact hints={[['Enter', 'stage'], ['Esc', 'cancel']]} />
    </Box>
  );
  return <Options title="Companion / Review to save" items={items} select={choose} note={error} onHighlight={() => setError('')} />;
}
