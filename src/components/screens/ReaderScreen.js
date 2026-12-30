import { useState, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { Box, Text, useStdin, useStdout } from 'ink';
import { useUI } from '../../ui-context.js';
import { getSource } from '../../sources/index.js';
import { setProgress, getConfig } from '../../state/store.js';
import { chapterLabel } from '../../domain/shape.js';
import { renderInline, imageSize } from '../../render/image.js';
import { pickInlineBackend, RENDERER_CYCLE } from '../../render/detect.js';
import { Spinner, ErrorView, KeyHints, ResizeHint } from '../ui.js';
import { displayWidth, truncateWidth, sanitizeTerminalText } from '../../lib/text.js';
import { getInkViewport, isInkViewportUsable } from '../../lib/layout.js';
import { NotFoundError } from '../../lib/AppError.js';
import { actionFor, keyLabel, rawKey } from '../../lib/shortcuts.js';
import { createKeyTokenizer } from '../../lib/keys.js';
import { anchoredTop, pageRenderId, panelOffset, readerMouse, readerPanel, resolvePageIndex, scrollAnchor } from '../../lib/reader.js';

const noMonitor = () => null;
const noSubscription = () => () => {};
const badgeColors = { attention: 'yellow', working: 'cyan', done: 'green', idle: 'gray' };

// Ink's useInput strips ESC and expects a complete key in one chunk. Observe
// the bytes its readable listener already consumes, without a competing read.
// Keep the stream decoder alive across renders, including badge updates.
function useReaderInput(mouse, handler) {
  const { stdin, setRawMode } = useStdin();
  const { stdout } = useStdout();
  const latest = useRef(handler);
  useLayoutEffect(() => { latest.current = handler; });
  useEffect(() => {
    const decoder = createKeyTokenizer((tokens) => {
      for (const token of tokens) {
        if (latest.current(token) === false) break;
      }
    });
    const onData = (data) => decoder.push(data.toString());
    setRawMode(true);
    stdin.on('data', onData);
    stdout.on('resize', mouse.cancel);
    if (mouse.start && stdout.isTTY) stdout.write(mouse.start);
    return () => {
      stdin.removeListener('data', onData);
      stdout.removeListener('resize', mouse.cancel);
      decoder.close();
      mouse.cancel();
      if (mouse.stop && stdout.isTTY) stdout.write(mouse.stop);
      setRawMode(false);
    };
  }, [mouse, stdin, stdout, setRawMode]);
}

export function ReaderScreen({ params }) {
  const { sourceId, manga, chapters, chapterIndex: startChapter, startPage = 0 } = params;
  const ui = useUI();
  const source = getSource(sourceId);
  const { cols, rows, paddingX } = getInkViewport(ui.dimensions);
  const usable = isInkViewportUsable({ cols, rows });
  const compact = rows < 4;

  const [chapterIndex, setChapterIndex] = useState(startChapter);
  const [pages, setPages] = useState(null);
  const [pageIndex, setPageIndex] = useState(startPage);
  const [anchor, setAnchor] = useState(null);
  const [rendered, setRendered] = useState(null);   // { lines, cols, rows }
  const [status, setStatus] = useState('loading');  // loading | ready | error
  const [error, setError] = useState(null);
  const [cfg] = useState(getConfig);
  const [fitMode, setFitMode] = useState(!!cfg.defaultFit);
  const [rendererPref, setRendererPref] = useState(cfg.renderer || 'auto');
  const [mouse] = useState(() => readerMouse(cfg));
  const [panel, setPanel] = useState(null);
  const [offset, setOffset] = useState(0);
  const monitor = ui.monitor;
  const snapshot = useSyncExternalStore(monitor?.subscribe ?? noSubscription, monitor?.getSnapshot ?? noMonitor);
  const label = (action) => keyLabel(action, cfg, 'cell', true);

  const chapter = chapters[chapterIndex];
  const viewportRows = Math.max(1, rows - (compact ? 2 : 3)); // header + help + optional gap
  const renderCache = useRef(new Map());
  const rendersInFlight = useRef(new Map());
  // Which chapter the loaded `pages` belong to. On a chapter change there's a
  // one-commit window where `chapter` is already the new one but `pages` (and
  // `status`) are still the old chapter's - anything pairing chapter.id with
  // pages must check this or it acts on a mismatched pair (see progress effect).
  const pagesFor = useRef(null);
  const backend = pickInlineBackend({ renderer: rendererPref }, ui.caps);

  // --- Load page descriptors when the chapter changes ---
  useEffect(() => {
    let cancelled = false;
    const ctrl = new AbortController();
    const chapterId = chapter.id;
    // Invalidate the descriptor/chapter pairing synchronously before any later
    // effect from this commit can render the old `pages` under the new chapter.
    pagesFor.current = null;
    setStatus('loading');
    setPages(null);
    setError(null);
    (async () => {
      try {
        const pgs = await source.getPages(chapterId, { signal: ctrl.signal });
        if (cancelled) return;
        if (!pgs.length) throw new NotFoundError('This chapter has no pages.');
        pagesFor.current = chapterId;
        setPageIndex((p) => resolvePageIndex(p, pgs.length));
        setPages(pgs);
      } catch (err) {
        if (!cancelled) {
          setError(err);
          setStatus('error');
        }
      }
    })();
    return () => {
      cancelled = true;
      ctrl.abort();
    };
  }, [chapter?.id]);

  const cacheKeyFor = (idx, chapterId = chapter?.id, descriptor = pages?.[idx]) =>
    `${pageRenderId(chapterId, idx, descriptor)}:${cols}:${viewportRows}:${backend}:${fitMode ? 'fit' : 'scroll'}`;
  const currentRenderKey = cacheKeyFor(pageIndex);
  useLayoutEffect(() => { mouse.cancel(); }, [mouse, currentRenderKey, usable, panel]);

  // Load + render one page into the cache, returning its lines. Defaults to the
  // current chapter; the cross-chapter prefetch passes the next chapter's id with
  // a descriptor from that chapter's own page list.
  const renderPage = async (idx, signal, { chapterId = chapter.id, descriptor = pages[idx] } = {}) => {
    const key = cacheKeyFor(idx, chapterId, descriptor);
    if (renderCache.current.has(key)) return renderCache.current.get(key);
    // A -> B -> A resize can return to the first size before its cancelled
    // foreground request has rejected. Never join an aborted producer.
    const existing = rendersInFlight.current.get(key);
    if (existing && !existing.signal.aborted) return existing.promise;

    const pending = (async () => {
      const buf = await source.loadPageBuffer(descriptor, { signal });
      let out;
      try {
        let renderCols = cols;
        if (fitMode) {
          const { width, height } = await imageSize(buf);
          // Pick a width so the whole page fits within the viewport height.
          renderCols = Math.max(1, Math.min(cols, Math.floor(viewportRows * 2 * (width / height))));
        }
        out = await renderInline(buf, { cols: renderCols, backend, maxRows: fitMode ? viewportRows : undefined });
      } catch (err) {
        // renderInline already retries a failed chafa encode with sharp.
        // Never discard an image on a cancelled or failed download.
        if (!signal.aborted) {
          try { await source.invalidatePage?.(descriptor, buf); } catch { /* retain decode error */ }
        }
        throw err;
      }
      const cache = renderCache.current;
      cache.set(key, out);
      // Rendered pages are big (one ANSI string per row) - keep a rolling window,
      // not the whole chapter, or a long session grows by megabytes per page.
      while (cache.size > 16) cache.delete(cache.keys().next().value);
      return out;
    })();
    rendersInFlight.current.set(key, { promise: pending, signal });
    const clearPending = () => {
      if (rendersInFlight.current.get(key)?.promise === pending) rendersInFlight.current.delete(key);
    };
    pending.then(clearPending, clearPending);
    return pending;
  };

  // Background prefetch (own controller - survives page turns, aborts on unmount).
  const prefetchers = useRef(new Set());
  useEffect(() => () => {
    for (const c of prefetchers.current) c.abort();
    prefetchers.current.clear();
  }, []);
  const prefetch = (idx) => {
    const key = cacheKeyFor(idx);
    if (pagesFor.current !== chapter.id
        || !pages?.[idx]
        || renderCache.current.has(key)
        || rendersInFlight.current.has(key)) return;
    const c = new AbortController();
    prefetchers.current.add(c);
    renderPage(idx, c.signal).catch(() => {}).finally(() => prefetchers.current.delete(c));
  };

  // On a last page the likeliest next page is the next chapter's first. Its
  // descriptor comes from that chapter's own getPages and it is keyed by that
  // chapter's id, so old `pages` still never render under another chapter (#32).
  // Arriving there joins it: through rendersInFlight once rendering started, or
  // through the source's request cache while the page list is still loading.
  const nextChapterLoads = useRef(new Set());
  const prefetchNextChapter = () => {
    const next = chapters[chapterIndex + 1];
    if (!next || pagesFor.current !== chapter.id) return;
    const key = cacheKeyFor(0, next.id, null); // the next chapter's revision is not known yet
    if (renderCache.current.has(key)
        || rendersInFlight.current.has(key)
        || nextChapterLoads.current.has(key)) return;
    const c = new AbortController();
    prefetchers.current.add(c);
    nextChapterLoads.current.add(key);
    source.getPages(next.id, { signal: c.signal })
      .then((pgs) => (pgs.length
        ? renderPage(0, c.signal, { chapterId: next.id, descriptor: pgs[0] })
        : null))
      .catch(() => {})
      .finally(() => {
        nextChapterLoads.current.delete(key);
        prefetchers.current.delete(c);
      });
  };

  // --- Render current page (no spinner flicker on cache hits) + prefetch next ---
  useEffect(() => {
    if (!usable || !pages || !pages[pageIndex] || pagesFor.current !== chapter.id) return;
    let cancelled = false;
    const ctrl = new AbortController();

    if (renderCache.current.has(cacheKeyFor(pageIndex))) {
      setRendered({ ...renderCache.current.get(currentRenderKey), key: currentRenderKey });
      setStatus('ready');
    } else {
      setStatus('loading');
      renderPage(pageIndex, ctrl.signal)
        .then((out) => {
          if (cancelled) return;
          setRendered({ ...out, key: currentRenderKey });
          setStatus('ready');
        })
        .catch((err) => {
          if (!cancelled && !ctrl.signal.aborted) {
            setError(err);
            setStatus('error');
          }
        });
    }
    prefetch(pageIndex + 1);
    if (pageIndex === pages.length - 1) prefetchNextChapter();

    return () => {
      cancelled = true;
      ctrl.abort();
    };
  }, [pages, currentRenderKey, usable]);

  // --- Persist reading progress on every settled page ---
  const lastSaved = useRef(null);
  useEffect(() => {
    // The pagesFor check closes the chapter-change window where `pages`/`status`
    // still belong to the PREVIOUS chapter: without it, leaving a 1-page chapter
    // (pageIndex 0 === stale pages.length - 1) instantly marked the NEW chapter
    // read on MangaDex before it even loaded.
    // Page changes also have a one-commit window with the old ready status.
    // Only the output actually committed for this page can advance progress.
    // A re-render for fit, resize or an alert is not a page turn. An older
    // reader window must not claim progress from a newer window.
    if (panel || !usable || (lastSaved.current?.chapterId === chapter.id && lastSaved.current.page === pageIndex)
        || status !== 'ready' || !pages || pagesFor.current !== chapter.id
        || rendered?.key !== currentRenderKey) return;
    setProgress(manga.key, {
      source: sourceId,
      mangaId: manga.id,
      mangaTitle: manga.title,
      chapterId: chapter.id,
      chapterNumber: chapter.number,
      chapterVolume: chapter.volume,
      page: pageIndex,
    });
    lastSaved.current = { chapterId: chapter.id, page: pageIndex };
    // Reaching the last page = finished the chapter → push a read-marker to
    // MangaDex. Self-guarded (login + setting) and deduped inside the source.
    if (pageIndex === pages.length - 1 && source.syncChapterRead) {
      source.syncChapterRead(manga.id, chapter.id);
    }
  }, [pageIndex, chapter?.id, status, rendered, currentRenderKey, panel, usable]);

  // --- Navigation helpers ---
  const lines = rendered?.lines || [];
  const maxScroll = Math.max(0, lines.length - viewportRows);
  const scroll = anchoredTop(anchor, lines.length, maxScroll);
  const pan = (delta) => {
    setAnchor((old) => {
      const from = anchoredTop(old, lines.length, maxScroll);
      const top = Math.max(0, Math.min(maxScroll, from + delta));
      return top === from ? old : scrollAnchor(top, lines.length, maxScroll);
    });
  };

  const changeChapter = (delta, target = 0) => {
    const next = chapterIndex + delta;
    if (next < 0 || next >= chapters.length) return;
    setChapterIndex(next);
    setPageIndex(target);
    setAnchor(null);
  };
  const nextPage = () => {
    if (!pages || pagesFor.current !== chapter.id) return; // a blind advance would skip a chapter
    if (pageIndex < pages.length - 1) {
      setPageIndex(pageIndex + 1);
      setAnchor(null);
    } else {
      changeChapter(1);
    }
  };
  const prevPage = () => {
    if (!pages || pagesFor.current !== chapter.id) return;
    if (pageIndex > 0) {
      setPageIndex(pageIndex - 1);
      setAnchor(null);
    } else {
      changeChapter(-1, null);
    }
  };
  const cycleRenderer = () => {
    const i = RENDERER_CYCLE.indexOf(rendererPref);
    setRendererPref(RENDERER_CYCLE[(i + 1) % RENDERER_CYCLE.length]);
  };

  const overlay = panel && readerPanel(panel, 'cell', cfg, snapshot, cols, rows, offset);
  useReaderInput(mouse, (token) => {
    const ready = usable && !panel && status === 'ready'
      && rendered?.key === currentRenderKey && pagesFor.current === chapter.id;
    const click = mouse.read(token, ready ? {
      left: 1, right: cols + 2 * paddingX, top: 2, bottom: viewportRows + 1,
    } : null);
    const action = click || actionFor('cell', rawKey(token), cfg);
    if (!action) return;
    if (panel) {
      if (['help', 'alerts', 'back', 'quit'].includes(action)) {
        setPanel(null);
        if (panel === 'alerts') monitor?.acknowledge();
        return false;
      }
      setOffset(panelOffset(action, overlay));
      return;
    }
    if (action === 'back') { ui.goBack({ chapterId: chapter.id }); return false; }
    if (action === 'quit') { ui.exit(); return false; }
    if (!usable) return;
    if (action === 'help' || action === 'alerts') {
      setOffset(0);
      setPanel(action);
      return false;
    }
    if (action === 'nextPage') nextPage();
    else if (action === 'prevPage') prevPage();
    else if (action === 'nextChapter') changeChapter(1);
    else if (action === 'prevChapter') changeChapter(-1);
    else if (action === 'fit') { setAnchor(null); setFitMode((f) => !f); }
    else if (action === 'renderer') cycleRenderer();
    else if (ready) {
      const step = Math.max(1, viewportRows - 1);
      if (action === 'scrollDown') pan(1);
      else if (action === 'scrollUp') pan(-1);
      else if (action === 'wheelDown') pan(3);
      else if (action === 'wheelUp') pan(-3);
      else if (action === 'pageDown' || action === 'readThrough') {
        if (scroll >= maxScroll) nextPage();
        else pan(step);
      } else if (action === 'pageUp') pan(-step);
      else if (action === 'top') setAnchor(null);
      else if (action === 'bottom') pan(maxScroll);
    }
  });

  // --- Render ---
  const pageLabel = pages ? `${pageIndex + 1}/${pages.length}` : '…';
  const slice = lines.slice(scroll, scroll + viewportRows);
  const position = `${pageLabel}${fitMode && cols >= displayWidth(pageLabel) + 4 ? ' fit' : ''}`;
  const badge = truncateWidth(sanitizeTerminalText(snapshot?.badge), Math.max(0, cols - displayWidth(position) - 1));
  const freeCols = cols - displayWidth(badge) - (badge ? 1 : 0);
  const chapterText = truncateWidth(sanitizeTerminalText(chapterLabel(chapter)),
    Math.min(24, Math.max(0, freeCols - displayWidth(position) - 1)));
  const rightLabel = truncateWidth(chapterText ? `${chapterText} ${position}` : position, cols);
  const title = truncateWidth(sanitizeTerminalText(manga.title), Math.max(0, freeCols - displayWidth(rightLabel) - 1));

  if (!usable) return <ResizeHint />;
  if (overlay) {
    return (
      <Box flexDirection="column">
        <Text bold color="magentaBright" wrap="truncate-end">{overlay.title}</Text>
        <Box flexDirection="column" height={overlay.height} overflow="hidden">
          {overlay.lines.map((line, i) => <Text key={i} wrap="truncate-end">{line}</Text>)}
        </Box>
        <Text dimColor wrap="truncate-end">{overlay.footer}</Text>
      </Box>
    );
  }

  return (
    <Box flexDirection="column">
      <Box justifyContent="space-between">
        <Text color="magentaBright" bold wrap="truncate-end">{title}</Text>
        {badge ? <Text bold color={badgeColors[snapshot.tone]} wrap="truncate-end">{badge}</Text> : null}
        <Text wrap="truncate-end">{rightLabel}</Text>
      </Box>

      <Box height={viewportRows} flexDirection="column" overflow="hidden">
        {status === 'loading' ? (
          <Spinner label={pages ? `Rendering page ${pageIndex + 1}` : 'Loading chapter'} />
        ) : status === 'error' ? (
          <Box flexDirection="column">
            <ErrorView error={error} />
            <Text dimColor>Press {label('nextChapter')}/{label('prevChapter')} to skip to another chapter, or {label('back')} to go back.</Text>
          </Box>
        ) : rendered?.key !== currentRenderKey ? (
          <Spinner label={`Rendering page ${pageIndex + 1}`} />
        ) : (
          slice.map((ln, i) => (
            <Text key={scroll + i} wrap="truncate-end">{ln}</Text>
          ))
        )}
      </Box>

      <KeyHints
        compact={compact}
        hints={[
          [label('help'), 'help'],
          ...(monitor ? [[label('alerts'), 'alerts']] : []),
          [`${label('prevPage')}/${label('nextPage')}`, 'page'],
          [`${label('scrollUp')}/${label('scrollDown')}`, 'scroll'],
          [`${label('nextChapter')}/${label('prevChapter')}`, 'chapter'],
          [label('fit'), fitMode ? 'scroll' : 'fit'],
          [label('renderer'), `render:${rendererPref}`],
          [label('back'), 'back'],
        ]}
      />
    </Box>
  );
}
