import { actionFor, inkKey, keyLabel } from '../../lib/shortcuts.js';
import { useState, useEffect } from 'react';
import { Box, Text, useInput } from 'ink';
import { useUI } from '../../ui-context.js';
import { getSource, listAllChapters } from '../../sources/index.js';
import { getProgress } from '../../state/store.js';
import { isLoggedIn } from '../../sources/mangadex/auth.js';
import { chapterLabel } from '../../domain/shape.js';
import { List } from '../List.js';
import { Header, Spinner, ErrorView, KeyHints, ResizeHint } from '../ui.js';
import { truncateWidth, sanitizeTerminalText } from '../../lib/text.js';
import { getInkViewport, isInkViewportUsable } from '../../lib/layout.js';

export function MangaScreen({ params }) {
  const { sourceId, manga: initial, notice, resumeUnavailableFor = null } = params;
  const ui = useUI();
  const source = getSource(sourceId);

  const [manga, setManga] = useState(initial);
  const [chapters, setChapters] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [readSet, setReadSet] = useState(null); // chapter ids read on MangaDex
  const progress = getProgress(initial.key);
  const availableProgress = progress && chapters.some((chapter) => chapter.id === progress.chapterId)
    ? progress
    : null;
  // Recovery suppression belongs only to the stale progress entry that opened
  // this route. Once the user reads a valid chapter and comes back, its new
  // progress immediately restores Resume and removes the obsolete warning.
  const recoveryPending = resumeUnavailableFor != null
    && (!progress || progress.chapterId === resumeUnavailableFor);
  const resumableProgress = recoveryPending ? null : availableProgress;

  useEffect(() => {
    let cancelled = false;
    const ctrl = new AbortController();
    setLoading(true);
    setError(null);
    (async () => {
      try {
        const [full, chs] = await Promise.all([
          source.getManga(initial.id, { signal: ctrl.signal }).catch(() => initial),
          listAllChapters(source, initial.id, { signal: ctrl.signal }),
        ]);
        if (cancelled) return;
        setManga(full);
        setChapters(chs);
        // Decorate the list with MangaDex read-markers (logged-in only).
        if (isLoggedIn() && source.getReadMarkers) {
          source.getReadMarkers(initial.id, { signal: ctrl.signal })
            .then((ids) => { if (!cancelled) setReadSet(new Set(ids)); })
            .catch(() => {}); // decorative - never block the screen on this
        }
      } catch (err) {
        if (!cancelled) setError(err);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      ctrl.abort();
    };
  }, [initial.key]);

  const openAt = (index, startPage = 0) =>
    ui.openReader({ sourceId, manga, chapters, chapterIndex: index, startPage });

  const resume = () => {
    if (!resumableProgress) return;
    const idx = chapters.findIndex((c) => c.id === resumableProgress.chapterId);
    if (idx >= 0) openAt(idx, resumableProgress.page || 0);
  };

  useInput((input, key) => {
    if (ui.blocked) return;
    const action = actionFor('manga', inkKey(input, key), ui.config);
    if (action === 'resume' && resumableProgress && chapters.length) resume();
  });

  const viewport = getInkViewport(ui.dimensions);
  if (!isInkViewportUsable(viewport)) return <ResizeHint />;
  const { cols, rows } = viewport;
  const compact = rows < 15;
  const clip = (value, size = cols) => truncateWidth(sanitizeTerminalText(value), size);
  // Leave at least one selectable chapter when a split gets very short.
  const showHeader = rows >= 5;
  const showNotice = notice && (resumeUnavailableFor == null || recoveryPending);
  const showResume = resumableProgress && rows >= 6;
  const showTags = !compact && manga.tags?.length > 0;
  const showDescription = !compact && manga.description;
  const overhead = (showHeader ? compact ? 1 : 3 : 0) + (compact ? 1 : 2)
    + (showNotice ? 1 : 0) + (showResume ? 1 : 0) + (showTags ? 1 : 0)
    + (showDescription ? 1 : 0) + (rows >= 6 ? 1 : 0);
  const showPosition = rows - overhead > 1 && chapters.length > rows - overhead;
  const listHeight = rows - overhead - Number(showPosition);
  const resumeChapterId = resumableProgress?.chapterId;

  return (
    <Box width={cols} flexDirection="column">
      {showHeader && <Header
        compact={compact}
        title={clip(manga.title)}
        subtitle={clip([manga.authors?.join(', '), manga.status].filter(Boolean).join(' · ')) || ' '}
      />}
      {showNotice && <Text color="yellow" wrap="truncate-end">{clip(notice)}</Text>}
      {showTags && <Text color="blue" wrap="truncate-end">{clip(manga.tags.join(' · '))}</Text>}
      {showDescription && <Text dimColor wrap="truncate-end">{clip(manga.description.replace(/\s+/g, ' '))}</Text>}
      {showResume && <Text color="green" wrap="truncate-end">
        {clip(`▶ Resume Ch.${resumableProgress.chapterNumber ?? '?'} p.${(resumableProgress.page || 0) + 1}  (press ${keyLabel('resume', ui.config, 'manga', true)})`)}
      </Text>}
      <Box flexDirection="column">
        {rows >= 6 && <Text bold wrap="truncate-end">{`Chapters ${chapters.length ? `(${chapters.length})` : ''}`}</Text>}
        {loading ? <Spinner label="Loading chapters" /> : null}
        {error ? <ErrorView error={error} /> : null}
        {!loading && !error ? (
          <List
            items={chapters}
            initialIndex={ui.view?.chapterId ? chapters.findIndex(c => c.id === ui.view.chapterId) : 0}
            height={listHeight} showPosition={showPosition}
            onSelect={(_c, index) => openAt(index)}
            emptyText="No chapters available in this language (try changing language in Settings)."
            renderItem={(ch, active) => {
              const isResume = ch.id === resumeChapterId;
              const read = readSet?.has(ch.id);
              return (
                <Box key={ch.id}>
                  <Text
                    wrap="truncate-end" inverse={active}
                    color={active ? 'cyanBright' : isResume ? 'green' : undefined}
                    dimColor={!active && read && !isResume}
                  >
                    {` ${isResume ? '▶ ' : read ? '✓ ' : '  '}${clip(chapterLabel(ch), cols - 4)} `}
                  </Text>
                </Box>
              );
            }}
          />
        ) : null}
      </Box>
      <KeyHints compact={compact} hints={[['@move', 'move'], ['@select', 'read'], ...(resumableProgress ? [['@resume', 'resume']] : []), ['@back', 'back']]} />
    </Box>
  );
}
