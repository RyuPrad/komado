import { useLayoutEffect, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { useUI } from '../../ui-context.js';
import { getInkViewport } from '../../lib/layout.js';
import { bindings, keysFor, keyLabel, inkKey, conflictFor, namedKeys } from '../../lib/shortcuts.js';
import { refreshConfig, setConfig } from '../../state/store.js';
import { launchSettings } from '../../companion/integrations.js';
import { Options } from '../Options.js';
import { KeyHints } from '../ui.js';

export function ShortcutsScreen() {
  const ui = useUI();
  const { config, setTyping } = ui;
  const { cols, rows } = getInkViewport(ui.dimensions);
  const [{ shortcut, terminal }] = useState(() => launchSettings(config));
  const [editing, setEditing] = useState(null);
  const [message, setMessage] = useState('');
  const binding = bindings.find(b => b.id === editing?.id);
  const keys = binding ? keysFor(binding.id, config) : [];
  const begin = (edit, note = '') => { setEditing(edit); setMessage(note); };
  // A fixed, exclusive editor lets the user replace even their select/back
  // keys. It never forwards the captured keystroke to the underlying menu.
  useLayoutEffect(() => {
    setTyping(!!editing);
    return () => setTyping(false);
  }, [editing, setTyping]);

  function commit(editKeys) {
    let conflict;
    try {
      const saved = setConfig(latest => {
        // Another window may have changed a different key, even on this
        // action. Check conflicts and apply the edit to the same snapshot.
        const shortcuts = { ...latest.shortcuts };
        const replacement = editKeys(keysFor(binding.id, latest));
        // An explicit override also applies to the distinct cell defaults.
        const defaults = binding.keys;
        const reset = !binding.cellKeys && replacement?.length === defaults.length
          && replacement.every((key, i) => key === defaults[i]);
        if (replacement && !reset) shortcuts[binding.id] = replacement;
        else delete shortcuts[binding.id];
        conflict = conflictFor(binding.id, { shortcuts });
        return conflict ? null : { shortcuts };
      });
      if (conflict) { refreshConfig(); setMessage(conflict); return; }
      begin(null, `Saved ${binding.label}   ${keyLabel(binding.id, saved)}`);
    } catch { setMessage('Could not save. Check config.json and try again.'); }
  }

  useInput((input, key) => {
    if (!editing) return;
    const token = inkKey(input, key);
    if (token === 'Esc') return begin(null);
    if (!binding) {
      if (token === 'Enter') {
        try { setConfig({ shortcuts: {} }); }
        catch { setMessage('Unable to reset. Check config.json.'); return; }
        begin(null, 'In-app shortcuts restored.');
      }
      return;
    }
    if (editing.slot == null) {
      if (token === '1' || token === '2') begin({ id: binding.id, slot: Number(token) - 1 });
      if (token === 'r') commit(() => null);
      if (token === 'd' && keys.length === 2) commit(current => current.slice(0, 1));
      return;
    }
    if (editing.picker != null) {
      const move = token === 'Down' ? 1 : token === 'Up' ? -1 : 0;
      if (move) begin({ ...editing, picker: (editing.picker + move + namedKeys.length) % namedKeys.length });
      if (token !== 'Enter') return;
    } else if (key.backspace || key.delete) {
      return begin({ ...editing, picker: 0 });
    }
    const value = editing.picker == null ? token : namedKeys[editing.picker];
    if (!value) { setMessage('Use one printable key or Backspace for named keys.'); return; }
    commit(current => {
      const next = [...current];
      next[editing.slot] = value;
      return next;
    });
  }, { isActive: !!editing });

  const items = [
    { id: 'launch', label: 'Open Companion', value: terminal === 'manual' ? 'manual' : shortcut, detail: 'Change the terminal shortcut in Companion, then review setup.' },
    ...bindings.map(b => {
      const label = keyLabel(b.id, config);
      const cell = keyLabel(b.id, config, 'cell');
      const value = label === cell ? label : `${label} or ${cell}`;
      const detail = b.cellKeys ? `Pixels ${label}   Cells ${cell}   A custom binding applies to both.`
        : b.scopes.includes('pixel') && !b.scopes.includes('home') ? 'Reading' : b.scopes.join(', ');
      return { ...b, value, detail };
    }),
    { id: 'reset', label: 'Restore all in-app shortcuts', detail: 'Keep the terminal launch shortcut and all other settings.' },
  ];
  const pick = ({ id }) => {
    if (id === 'launch') return ui.navigate('settings', { section: 'companion', editLaunch: true });
    begin({ id });
  };
  const prompt = !binding ? 'Enter to restore all in-app shortcuts.'
    : editing.slot == null ? '1 primary   2 alternate   d remove alternate   r reset action'
    : editing.picker != null ? `Up/Down to choose   [ ${namedKeys[editing.picker]} ]   Enter to save`
    : 'Press a key to save it, or Backspace to pick a named key.';

  return (
    <Box flexDirection="column">
      <Box display={editing ? 'none' : 'flex'} flexDirection="column">
        <Options active={!editing} title="Keyboard shortcuts" items={items} select={pick}
          note={message} onHighlight={() => setMessage('')} />
      </Box>
      {editing && <Box flexDirection="column" width={cols} height={rows} overflow="hidden">
        <Text color="cyanBright" bold wrap="truncate-end">
          {binding ? `${binding.label}   ${keys.join('/')}` : 'Reset shortcuts?'}
        </Text>
        <Text>{prompt}</Text>
        {message ? <Text color="yellow">{message}</Text> : null}
        <KeyHints hints={[['Esc', 'cancel']]} compact />
      </Box>}
    </Box>
  );
}
