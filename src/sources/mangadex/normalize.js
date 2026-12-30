import { makeManga, makeChapter, globalKey } from '../../domain/shape.js';
import { SourceError } from '../../lib/AppError.js';
import { MANGADEX } from '../../config.js';

const SOURCE = 'mangadex';
const record = value => value && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' ? value : '';
const rows = value => Array.isArray(value) ? value.filter(record) : [];

export function validateEntry(entry) {
  if (!text(entry?.id).trim() || !record(entry.attributes)) {
    throw new SourceError('Invalid MangaDex result. Please try again.');
  }
  return entry;
}


// MangaDex localizes strings as { en: "...", ja: "..." }. Prefer English, then
// whatever's first.
function localized(map) {
  if (!record(map)) return '';
  return text(map.en) || Object.values(map).find(value => text(value)) || '';
}

export function normalizeManga(entry) {
  const attr = validateEntry(entry).attributes;
  const rels = rows(entry.relationships);

  const cover = rels.find((r) => r.type === 'cover_art');
  const coverFile = text(cover?.attributes?.fileName);
  const coverUrl = coverFile
    ? `${MANGADEX.uploads}/covers/${entry.id}/${coverFile}.512.jpg`
    : null;

  const authors = [
    ...new Set(
      rels
        .filter((r) => r.type === 'author' || r.type === 'artist')
        .map((r) => text(r.attributes?.name))
        .filter(Boolean),
    ),
  ];

  const altTitles = rows(attr.altTitles)
    .map(localized)
    .filter(Boolean);

  const tags = rows(attr.tags)
    .map((t) => localized(t.attributes?.name))
    .filter(Boolean);

  return makeManga({
    source: SOURCE,
    id: entry.id,
    title: localized(attr.title) || altTitles[0] || 'Untitled',
    altTitles,
    description: localized(attr.description),
    authors,
    status: text(attr.status) || 'unknown',
    tags,
    coverUrl,
    language: text(attr.originalLanguage) || 'en',
    raw: entry,
  });
}

export function normalizeChapter(entry, mangaKey) {
  const attr = validateEntry(entry).attributes;
  const mangaRel = rows(entry.relationships).find((r) => r.type === 'manga');
  return makeChapter({
    source: SOURCE,
    id: entry.id,
    mangaKey: mangaKey || (text(mangaRel?.id) ? globalKey(SOURCE, mangaRel.id) : null),
    number: text(attr.chapter) || (Number.isFinite(attr.chapter) ? String(attr.chapter) : null),
    volume: text(attr.volume) || (Number.isFinite(attr.volume) ? String(attr.volume) : null),
    title: text(attr.title),
    language: text(attr.translatedLanguage) || 'en',
    pages: attr.pages ?? null,
    publishedAt: text(attr.publishAt) ? new Date(attr.publishAt) : null,
    raw: entry,
  });
}
