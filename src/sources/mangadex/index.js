import { mdGet, mdSend } from './client.js';
import { isLoggedIn, getSessionGeneration } from './auth.js';
import { normalizeManga, normalizeChapter, validateEntry } from './normalize.js';
import { fetchWithBackoff } from '../../lib/fetchWithBackoff.js';
import { createCache } from '../../lib/cache.js';
import { envelope, paginate } from '../../lib/envelope.js';
import { NotFoundError, SourceError } from '../../lib/AppError.js';
import { MANGADEX } from '../../config.js';
import { globalKey } from '../../domain/shape.js';
import { getConfig } from '../../state/store.js';
import { readCachedPage, writeCachedPage, discardCachedPage } from '../../state/pageCache.js';
import { logger } from '../../lib/logger.js';

export const id = 'mangadex';
export const label = 'MangaDex';
export const remote = true;

const cache = createCache({ ttlMs: 5 * 60_000, negativeTtlMs: 15_000 });

// Check structure inside the shared loader. A malformed 200 must not
// poison five minutes of retries or make pagination repeat the same offset.
function collection(res, offset) {
  if (!Array.isArray(res?.data) || !Number.isSafeInteger(res.offset) || res.offset !== offset
      || !Number.isSafeInteger(res.limit) || res.limit <= 0
      || !Number.isSafeInteger(res.total) || res.total < 0) {
    throw new SourceError('Invalid MangaDex results or pagination. Please try again.');
  }
  res.data.forEach(validateEntry);
  return res;
}

export async function search(query, { offset = 0, limit = MANGADEX.pageLimit, signal } = {}) {
  const cfg = getConfig();
  const order = query ? { relevance: 'desc' } : { followedCount: 'desc' };
  const key = `search:${query}:${offset}:${limit}:${cfg.contentRating.join(',')}`;
  const res = await cache.wrap(key, () =>
    mdGet('/manga', {
      title: query || undefined,
      limit,
      offset,
      includes: ['cover_art', 'author', 'artist'],
      contentRating: cfg.contentRating,
      hasAvailableChapters: 'true',
      order,
    }).then(res => collection(res, offset)),
    undefined, { signal },
  );
  const data = res.data.map(normalizeManga);
  return envelope(data, {
    pagination: paginate({ offset: res.offset, limit: res.limit, total: res.total }),
    meta: { source: id, query },
  });
}

export async function getManga(mangaId, { signal } = {}) {
  const res = await cache.wrap(`manga:${mangaId}`, () =>
    mdGet(`/manga/${mangaId}`, { includes: ['cover_art', 'author', 'artist'] }).then(response => {
      if (response?.data === null) throw new NotFoundError(`Manga ${mangaId} not found`);
      const entry = validateEntry(response?.data);
      if (entry.id !== mangaId) throw new SourceError('MangaDex returned a different title. Please try again.');
      return entry;
    }),
    undefined, { signal },
  );
  return normalizeManga(res);
}

export async function listChapters(mangaId, { offset = 0, limit = 96, language, signal } = {}) {
  const cfg = getConfig();
  const lang = language || cfg.language;
  // Ratings are a set semantically. Normalize them so a changed set invalidates
  // the feed cache while a harmless ordering change keeps sharing the same entry.
  const ratings = [...new Set(cfg.contentRating || [])].sort();
  const key = `chapters:${mangaId}:${lang}:${offset}:${limit}:${ratings.join(',')}`;
  const res = await cache.wrap(key, () =>
    mdGet(`/manga/${mangaId}/feed`, {
      limit,
      offset,
      translatedLanguage: lang ? [lang] : undefined,
      contentRating: ratings,
      includes: ['scanlation_group'],
      order: { volume: 'asc', chapter: 'asc' },
    }).then(res => collection(res, offset)),
    undefined, { signal },
  );

  const mangaKey = globalKey(id, mangaId);
  // MangaDex returns one row per scanlation; collapse duplicates by chapter no.
  const seen = new Set();
  const data = [];
  for (const entry of res.data) {
    // Externally-hosted chapters (MangaPlus etc.) have no pages we can render.
    if (entry.attributes?.externalUrl) continue;
    const ch = normalizeChapter(entry, mangaKey);
    const dedup = `${ch.volume}:${ch.number}`;
    if (ch.number != null && seen.has(dedup)) continue;
    seen.add(dedup);
    data.push(ch);
  }
  return envelope(data, {
    pagination: paginate({ offset: res.offset, limit: res.limit, total: res.total }),
    meta: { source: id, mangaId, language: lang },
  });
}

// Page descriptors with a directly fetchable URL. The at-home token in baseUrl
// expires fast, so this is only briefly cached. `fresh` drops the cached server
// handout first - used to rebuild URLs after the token dies mid-chapter.
export async function getPages(chapterId, { signal, fresh = false } = {}) {
  const cfg = getConfig();
  const key = `pages:${chapterId}:${cfg.dataSaver ? 'ds' : 'hq'}`;
  if (fresh) cache.delete(key);
  return cache.wrap(key, async () => {
    const server = await mdGet(`/at-home/server/${chapterId}`, null);
    return pageDescriptors(server, chapterId, cfg);
  }, 60_000, { signal });
}

function pageDescriptors(server, chapterId, cfg) {
  if (!server?.chapter) throw new NotFoundError(`No pages for chapter ${chapterId}`);
  const invalid = () => new SourceError('Invalid MangaDex page list. Please try again.');
  const part = value => typeof value === 'string' && value.trim() && value !== '.' && value !== '..'
    && !/[/?#\\]/.test(value);
  if (!part(server.chapter.hash) || typeof server.baseUrl !== 'string' || !URL.canParse(server.baseUrl)
      || !['https:', 'http:'].includes(new URL(server.baseUrl).protocol)) throw invalid();

  // Prefer the configured quality, but fall back to the other if it's empty.
  let mode = cfg.dataSaver ? 'data-saver' : 'data';
  let files = cfg.dataSaver ? server.chapter.dataSaver : server.chapter.data;
  if (files == null || (Array.isArray(files) && !files.length)) {
    mode = cfg.dataSaver ? 'data' : 'data-saver';
    files = cfg.dataSaver ? server.chapter.data : server.chapter.dataSaver;
  }
  if (files != null && (!Array.isArray(files) || !files.every(part))) throw invalid();
  if (!files || !files.length) {
    throw new NotFoundError(`Chapter ${chapterId} has no hosted pages`);
  }
  return files.map((file, index) => ({
    index,
    chapterId,
    pageCount: files.length,
    url: `${server.baseUrl}/${mode}/${server.chapter.hash}/${file}`,
    // Names the image itself for the disk cache. The at-home baseUrl (and its
    // token) changes per handout, so it must not be part of the key.
    cacheKey: `mangadex/${mode}/${server.chapter.hash}/${file}`,
  }));
}

export async function loadPageBuffer(page, { signal } = {}) {
  const cached = await readCachedPage(page.cacheKey);
  if (cached) return cached;
  const fetchPage = (url) => fetchWithBackoff(url, {
    headers: { 'User-Agent': MANGADEX.userAgent },
    timeoutMs: 30_000,
    signal,
  });
  let res = await fetchPage(page.url);
  // The at-home baseUrl embeds a short-lived token: a chapter kept open longer
  // than its lifetime (a slow read) starts 4xx-ing on later pages. Rebuild the
  // URL from a fresh server handout and retry once before giving up.
  if (!res.ok && page.chapterId) {
    try { await res.body?.cancel(); } catch { /* ignore */ }
    const rebuilt = await getPages(page.chapterId, { signal, fresh: true });
    const retry = rebuilt?.[page.index];
    // Only the server URL may rotate under a live reader. New artwork or
    // a different page count would invalidate its last-page/read decision.
    if (!retry || retry.cacheKey !== page.cacheKey || retry.pageCount !== page.pageCount) {
      throw new NotFoundError('The chapter changed. Reopen it to reload the page list.');
    }
    res = await fetchPage(retry.url);
  }
  if (!res.ok) {
    try { await res.body?.cancel(); } catch { /* already closed */ }
    throw new NotFoundError(`Failed to load page ${page.index + 1} (${res.status})`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  writeCachedPage(page.cacheKey, buf); // best effort, off the reading path
  return buf;
}

export function invalidatePage(page, buf) {
  return discardCachedPage(page.cacheKey, buf);
}

// ---- Authenticated features (require login) ----------------------------

// The signed-in user's followed manga, normalized like search results.
export async function getFollows({ offset = 0, limit = MANGADEX.pageLimit, signal } = {}) {
  // /user/follows/manga rejects contentRating[] (HTTP 400) - it returns ALL of
  // the user's follows regardless of rating, which is what we want here anyway.
  const res = await mdGet('/user/follows/manga', {
    limit,
    offset,
    includes: ['cover_art', 'author', 'artist'],
  }, { signal, auth: true });
  const data = collection(res, offset).data.map(normalizeManga);
  return envelope(data, {
    pagination: paginate({ offset: res.offset, limit: res.limit, total: res.total }),
    meta: { source: id },
  });
}

// Chapter IDs the user has marked read for this manga (for decorating the list).
export async function getReadMarkers(mangaId, { signal } = {}) {
  const res = await mdGet(`/manga/${mangaId}/read`, null, { signal, auth: true });
  if (!Array.isArray(res?.data) || !res.data.every(value => typeof value === 'string')) {
    throw new SourceError('Invalid MangaDex read markers.');
  }
  return res.data;
}

export async function markChaptersRead(mangaId, chapterIdsRead, { signal, session, beforeAttempt } = {}) {
  if (!chapterIdsRead?.length) return;
  await mdSend('POST', `/manga/${mangaId}/read`, {
    chapterIdsRead,
    chapterIdsUnread: [],
  }, { signal, session, beforeAttempt });
}

// Fire-and-forget read-marker push when a chapter is finished. Self-guards on
// login + the syncProgress setting and dedupes per session, so a reader can
// call it freely (e.g. on every settle at the last page) without spamming.
let pushedRead = { generation: null, chapters: new Set() };
export async function syncChapterRead(mangaId, chapterId) {
  if (!chapterId) return;
  if (!isLoggedIn() || !getConfig({ fresh: true }).syncProgress) return;
  const generation = getSessionGeneration();
  if (pushedRead.generation !== generation) pushedRead = { generation, chapters: new Set() };
  const pushed = pushedRead.chapters;
  if (pushed.has(chapterId)) return;
  pushed.add(chapterId);
  try {
    await markChaptersRead(mangaId, [chapterId], {
      session: generation,
      beforeAttempt() {
        if (!getConfig({ fresh: true }).syncProgress) throw new SourceError('Reading sync disabled.');
      },
    });
  } catch (err) {
    pushed.delete(chapterId); // a stale failure must not clear the new session's set
    logger.warn('failed to push read marker', err);
  }
}
