import { useState, useLayoutEffect, useRef } from 'react';
import { Box, Text, useInput } from 'ink';
import TextInput from '../TextInput.js';
import { useUI } from '../../ui-context.js';
import { login } from '../../sources/mangadex/auth.js';
import { Header, Spinner, KeyHints, ResizeHint } from '../ui.js';
import { getInkViewport } from '../../lib/layout.js';
import { displayWidth, sanitizeTerminalText } from '../../lib/text.js';

// MangaDex needs an OAuth2 "personal client" (client id/secret registered at
// mangadex.org/settings) plus the account's username/password. Secret and
// password fields are masked.
const FIELDS = [
  { key: 'clientId', label: 'Client ID', mask: false },
  { key: 'clientSecret', label: 'Client Secret', mask: true },
  { key: 'username', label: 'Username / email', mask: false },
  { key: 'password', label: 'Password', mask: true },
];

export function LoginScreen() {
  const ui = useUI();
  const { setTyping } = ui;
  const { cols, rows } = getInkViewport(ui.dimensions);
  const compact = cols < 32;
  const usable = cols >= 12 && rows >= 4;
  const labelCols = compact ? 0 : 2 + Math.max(...FIELDS.map(f => displayWidth(f.label)));
  const oneField = compact || rows < 7;
  const showInstructions = rows >= 15 && cols >= 57;
  const [vals, setVals] = useState({ clientId: '', clientSecret: '', username: '', password: '' });
  const [idx, setIdx] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const mounted = useRef(true);
  const request = useRef(null);

  // The whole screen is a form - keep global keys (q / Esc) suppressed.
  useLayoutEffect(() => {
    mounted.current = true;
    setTyping(true);
    return () => {
      // Invalidate synchronously: a completion can arrive before passive cleanup.
      mounted.current = false;
      const ctrl = request.current;
      request.current = null;
      ctrl?.abort();
      setTyping(false);
    };
  }, [setTyping]);

  const setField = (key) => (v) => {
    setError(null);
    setVals((s) => ({ ...s, [key]: v }));
  };

  const submit = async () => {
    if (busy || request.current || !mounted.current) return;
    if (idx < FIELDS.length - 1) { setIdx(idx + 1); return; }
    if (FIELDS.some((f) => !vals[f.key].trim())) {
      setError(new Error('All four fields are required.'));
      return;
    }
    setBusy(true);
    setError(null);
    const ctrl = new AbortController();
    request.current = ctrl;
    const current = () => mounted.current && request.current === ctrl && !ctrl.signal.aborted;
    try {
      await login({
        clientId: vals.clientId.trim(),
        clientSecret: vals.clientSecret.trim(),
        username: vals.username.trim(),
        password: vals.password,
      }, { signal: ctrl.signal });
      if (current()) ui.goBack();
    } catch (err) {
      if (current()) setError(err);
    } finally {
      if (current()) {
        request.current = null;
        setBusy(false);
      }
    }
  };

  const cancel = () => {
    if (!mounted.current) return;
    mounted.current = false;
    const ctrl = request.current;
    request.current = null;
    ctrl?.abort();
    ui.goBack();
  };
  // A pending request or resize hint has no active editor. Escape must
  // still cancel the request immediately, even while the pane is tiny.
  useInput((_input, key) => {
    if (key.escape) cancel();
  }, { isActive: busy || !usable });

  if (!usable) return <ResizeHint />;
  return (
    <Box flexDirection="column" width={cols}>
      {!oneField && <Header title="Log in to MangaDex" subtitle="OAuth2 personal client" compact={!showInstructions} />}
      {showInstructions && (
        <Box flexDirection="column" marginBottom={1}>
          <Text dimColor>Get a personal client at mangadex.org/settings → API Clients.</Text>
          <Text dimColor>Use its ID and secret with your MangaDex login.</Text>
          <Text dimColor>New clients may need staff approval.</Text>
        </Box>
      )}
      {FIELDS.map((f, i) => {
        if (oneField && idx !== i) return null;
        return (
          <Box key={f.key} flexDirection={oneField ? 'column' : 'row'}>
            <Box width={oneField ? cols : labelCols} flexShrink={0}>
              <Text wrap="truncate-end" color={i === idx ? 'cyanBright' : undefined}>
                {oneField ? `${i + 1}/4 ${f.label}` : `${i === idx ? '› ' : '  '}${f.label}`}
              </Text>
            </Box>
            {!oneField && <Text dimColor>: </Text>}
            <Box height={1}>
              <TextInput width={oneField ? cols : cols - labelCols - 2}
                value={vals[f.key]} onChange={setField(f.key)} onSubmit={submit}
                onEscape={cancel} onField={step => setIdx(i => (i + step + FIELDS.length) % FIELDS.length)}
                onInvalidPaste={() => setError(new Error('Paste one field at a time.'))}
                focus={i === idx && !busy} mask={f.mask ? '*' : undefined}
                placeholder={i === idx ? 'type…' : ''} />
            </Box>
          </Box>
        );
      })}
      {busy ? <Spinner label="Signing in" /> : null}
      {error && <Text color="red" bold wrap="truncate-end">{sanitizeTerminalText(error.message || 'Sign-in failed.')}</Text>}
      <KeyHints compact hints={[['enter', 'next / submit'], ['tab ↑↓', 'fields'], ['esc', 'cancel']]} />
    </Box>
  );
}
