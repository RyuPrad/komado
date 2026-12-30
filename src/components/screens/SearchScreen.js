import { actionFor, inkKey, keyLabel } from '../../lib/shortcuts.js';
import { useState, useEffect, useLayoutEffect, useRef, useCallback } from 'react';
import { Box, Text, useInput } from 'ink';
import TextInput from '../TextInput.js';
import { useUI } from '../../ui-context.js';
import { getSource } from '../../sources/index.js';
import { List } from '../List.js';
import { Header, Spinner, KeyHints, ResizeHint } from '../ui.js';
import { truncateWidth, sanitizeTerminalText } from '../../lib/text.js';
import { getInkViewport } from '../../lib/layout.js';

const PAGE = 20;

export function SearchScreen({ params }) {
  const { sourceId, mode } = params;
  const ui = useUI();
  const saved = ui.view;
  const source = getSource(sourceId);
  const { setTyping } = ui;
  const [query, setQuery] = useState(saved?.submitted ?? '');
  const [warnings, setWarnings] = useState(saved?.warnings ?? []);
  const [submitted, setSubmitted] = useState(saved?.submitted ?? (mode === 'browse' ? '' : null));
  const [revision, setRevision] = useState(0);
  const [results, setResults] = useState(saved?.results ?? []);
  const [pagination, setPagination] = useState(saved?.pagination ?? null);
  const [highlighted, setHighlighted] = useState(saved?.index ?? 0);
  const [loading, setLoading] = useState(!saved && mode === 'browse');
  const [error, setError] = useState(saved?.error ?? null);
  const [focusInput, setFocusInput] = useState(!saved && mode !== 'browse');
  const activeRequest = useRef(null);
  const failedRequest = useRef(saved?.failed ?? null);
  const mounted = useRef(false);

  useLayoutEffect(() => {
    setTyping(focusInput);
    return () => setTyping(false);
  }, [focusInput, setTyping]);

  const fetchPage = useCallback(async (q, offset, append) => {
    if (!mounted.current || (append && activeRequest.current)) return;
    const previous = activeRequest.current;
    const request = { ctrl: new AbortController(), q, offset, append };
    activeRequest.current = request;
    previous?.ctrl.abort();
    failedRequest.current = null;
    setLoading(true);
    setError(null);
    try {
      const res = await source.search(q, { offset, limit: PAGE, signal: request.ctrl.signal });
      if (activeRequest.current !== request) return;
      setResults((prev) => (append ? [...prev, ...res.data] : res.data));
      setPagination(res.pagination);
      if (!append) setWarnings(res.meta?.warnings || []);
    } catch (err) {
      if (activeRequest.current !== request) return;
      failedRequest.current = { q, offset, append };
      setError(err);
    } finally {
      if (activeRequest.current === request) {
        activeRequest.current = null;
        setLoading(false);
      }
    }
  }, [source]);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const request = activeRequest.current;
      activeRequest.current = null;
      request?.ctrl.abort();
    };
  }, [source]);

  useEffect(() => {
    if (!saved && mode === 'browse') fetchPage('', 0, false);
  }, [mode, fetchPage, saved]);

  const onSubmit = () => {
    setSubmitted(query);
    setRevision((value) => value + 1);
    setResults([]);
    setWarnings([]);
    setPagination(null);
    setHighlighted(0);
    setFocusInput(false);
    fetchPage(query, 0, false);
  };

  const hasMore = pagination?.hasMore;
  const nextOffset = (pagination?.offset || 0) + (pagination?.limit || PAGE);
  useEffect(() => {
    // A highlight can arrive before loading settles. Recheck on completion too,
    // rather than relying on List's primitive-only notification effect to repeat.
    if (focusInput || loading || error || !hasMore || !results.length
        || highlighted < results.length - 2 || activeRequest.current) return;
    fetchPage(submitted ?? '', nextOffset, true);
  }, [focusInput, loading, error, hasMore, results.length, highlighted, submitted, nextOffset, fetchPage]);

  const { cols, rows } = getInkViewport(ui.dimensions);
  const usable = rows >= 3 && cols >= 8;
  const cancel = () => {
    // Keep the title aligned with the query for pagination and retry.
    if (submitted == null) return ui.goBack?.();
    setQuery(submitted);
    setFocusInput(false);
  };
  useInput((input, key) => {
    if (ui.blocked) return;
    if (focusInput) {
      if (!usable && key.escape) cancel();
      return;
    }
    const action = actionFor('search', inkKey(input, key), ui.config);
    if (action === 'search') setFocusInput(true);
    else if (action === 'retry' && (error || warnings.length) && !activeRequest.current) {
      const failed = failedRequest.current;
      if (failed) fetchPage(failed.q, failed.offset, failed.append);
      else if (warnings.length) onSubmit();
    }
  });

  const compact = rows < 14;
  const showHeader = rows >= 4;
  const showInput = focusInput || rows >= 4;
  const headerRows = showHeader ? compact ? 1 : 3 : 0;
  const footerRows = compact ? 1 : 2;
  const listMargin = compact ? 0 : 1;
  const available = rows - headerRows - Number(showInput) - footerRows - listMargin;
  const warning = warnings.length ? warnings[0] + (warnings.length > 1 ? ' (+' + (warnings.length - 1) + ')' : '') : '';
  const showStatus = Boolean(loading || error || warning) && available >= 2;
  const listBudget = Math.max(1, available - Number(showStatus));
  const showPosition = listBudget > 1 && results.length > listBudget;
  const listHeight = listBudget - Number(showPosition);
  const hints = focusInput
    ? [['enter', 'search'], ['esc', submitted == null ? 'back' : 'cancel']]
    : [...(error || warning ? [['@retry', 'retry']] : []), ['@move', 'move'], ['@select', 'open'], ['@search', 'search'], ['@back', 'back']];

  const empty = loading || error ? ' ' : warning
    ? 'Check Settings > Library, then retry.'
    : sourceId === 'local' && ui.config?.localLibraryPaths?.length === 0
      ? 'Add a folder in Settings > Library.'
      : submitted === '' ? 'Nothing found.' : `No results for "${sanitizeTerminalText(submitted)}".`;

  if (!usable) return <ResizeHint />;

  return (
    <Box flexDirection="column" width={cols}>
      {showHeader ? (
        <Header title={source.label} compact={compact}
          subtitle={sourceId === 'local' ? 'filter your local library' : 'search the online catalog'} />
      ) : null}
      {showInput ? (
        <Box height={1}>
          <Text color={focusInput ? 'cyanBright' : 'gray'}>{focusInput ? '› ' : '  '}</Text>
          <Text wrap="truncate-end">
            <TextInput key={focusInput ? 'editing' : 'settled'} width={cols - 2} value={query} onChange={setQuery} onSubmit={onSubmit}
              onEscape={cancel} focus={focusInput && !ui.blocked}
              placeholder={sourceId === 'local' ? 'type to filter…' : 'type a title, enter to search…'} />
          </Text>
        </Box>
      ) : null}
      {showStatus ? error
        ? <Text color="red" wrap="truncate-end">{sanitizeTerminalText(`${keyLabel('retry', ui.config, 'search', true)} retry · ${error.message || 'Loading failed'}`)}</Text>
        : loading ? <Spinner label="Loading" />
        : <Text color="yellow" wrap="truncate-end">{sanitizeTerminalText(warning)}</Text>
        : null}
      {submitted !== null ? (
        <Box flexDirection="column" marginTop={listMargin}>
          <List key={revision} items={results} isActive={!focusInput} height={listHeight} showPosition={showPosition}
            initialIndex={highlighted}
            onSelect={(m, index) => {
              ui.remember?.({ results, pagination, index, error, failed: failedRequest.current, submitted, warnings });
              ui.navigate('manga', { sourceId, manga: m });
            }}
            onHighlight={(_item, index) => setHighlighted(index)}
            emptyText={empty}
            renderItem={(m, active) => (
              <Text key={m.key} inverse={active} color={active ? 'cyanBright' : undefined} wrap="truncate-end">
                {truncateWidth(sanitizeTerminalText(` ${m.title}  ${m.source === 'local' ? `${m.chaptersCount ?? '?'} ch` : m.status || ''}`), cols)}
              </Text>
            )} />
        </Box>
      ) : null}
      <KeyHints compact={compact} hints={hints} />
    </Box>
  );
}
