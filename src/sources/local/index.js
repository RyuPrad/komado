import fs from 'node:fs';
import { isUtf8 } from 'node:buffer';
import os from 'node:os';
import path from 'node:path';
import { makeManga, makeChapter, globalKey } from '../../domain/shape.js';
import { envelope, paginate } from '../../lib/envelope.js';
import { naturalSort, naturalCompare } from '../../lib/natsort.js';
import { NotFoundError, SourceError } from '../../lib/AppError.js';
import { sanitizeTerminalText } from '../../lib/text.js';
import { getConfig, refreshConfig } from '../../state/store.js';
import { readRegularFile } from './file.js';
import {
  isArchive, isMetadata, isPageImage, listArchiveImages, localRevision, readArchiveEntry,
} from './archive.js';

export const id = 'local';
export const label = 'Local library';
export const remote = false;

const expandHome = (p) => (p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p);

// Built model: mangaId(=path) -> { mangaId, title, chapters: [{ kind, dir|file, name }] }
let model = null;
let scanWarnings = [];

function folderIssue(dir, code) {
  let label = 'Unavailable', action = 'Reconnect and retry';
  if (code === 'ENOENT') {
    label = 'Missing folder';
    action = 'Check or reconnect';
  } else if (code === 'ENOTDIR') {
    label = 'Not a folder';
    action = 'Choose the parent directory of';
  } else if (code === 'EACCES' || code === 'EPERM') {
    label = 'Access denied';
    action = 'Check permissions for';
  }
  return { label, message: sanitizeTerminalText(label + '. ' + action + ' ' + dir) };
}

// Settings only needs to check each root, without walking the entire library.
// Check traversal separately: a directory can be readable but not searchable.
export function libraryIssue(folder) {
  const dir = path.resolve(expandHome(folder));
  try {
    fs.opendirSync(dir).closeSync();
    if (process.platform !== 'win32') fs.accessSync(dir, fs.constants.X_OK);
    return null;
  } catch (err) { return folderIssue(dir, err.code); }
}

function listDir(dir, warnings) {
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true, encoding: 'buffer' });
    if (process.platform !== 'win32') fs.accessSync(dir, fs.constants.X_OK);
    const files = [];
    for (const entry of entries) {
      // A lossy decode can turn several distinct POSIX byte names into
      // the same path, or even open an unrelated file named with U+FFFD.
      if (!isUtf8(entry.name)) {
        warnings?.add(sanitizeTerminalText('Rename non-UTF-8 filenames in ' + dir));
        continue;
      }
      const name = entry.name.toString();
      if (!isMetadata(name)) files.push({
        name, directory: entry.isDirectory(), file: entry.isFile(), symlink: entry.isSymbolicLink(),
      });
    }
    return files;
  } catch (err) {
    const { message } = folderIssue(dir, err.code);
    // A scan can keep unrelated titles, but an opened chapter needs a real
    // error if the folder disappeared between browsing and reading.
    if (!warnings) throw new SourceError(message, { cause: err });
    warnings.add(message);
    return [];
  }
}
const hasImages = entries => entries.some(d => d.file && isPageImage(d.name));
const cleanName = (name) => name.replace(/\.(cbz|zip|cbr|rar)$/i, '');
const chapterLocation = (chapter) => chapter.kind === 'dir' ? chapter.dir : chapter.file;
const localChapterId = (mangaId, chapter) => (
  `${mangaId}#path:${Buffer.from(chapterLocation(chapter)).toString('base64url')}`
);

// A directory is a manga. Group image subfolders and archives into one
// reading order. Otherwise loose images form a single chapter.
function buildMangaFromDir(dirPath, warnings) {
  const entries = listDir(dirPath, warnings);
  const chapters = [];

  const chapterDirs = entries.filter((e) => e.directory && hasImages(listDir(path.join(dirPath, e.name), warnings)));
  for (const d of chapterDirs) {
    chapters.push({ kind: 'dir', dir: path.join(dirPath, d.name), name: d.name });
  }
  const archives = entries.filter((e) => e.file && isArchive(e.name));
  for (const f of archives) {
    chapters.push({ kind: 'archive', file: path.join(dirPath, f.name), name: f.name });
  }
  if (chapters.length === 0 && hasImages(entries)) {
    chapters.push({ kind: 'dir', dir: dirPath, name: path.basename(dirPath) });
  }
  return chapters.length ? {
    mangaId: dirPath, title: path.basename(dirPath), chapters: naturalSort(chapters, ch => cleanName(ch.name)),
  } : null;
}

// A standalone .cbz/.zip is a single-chapter manga.
function buildMangaFromArchive(filePath) {
  return {
    mangaId: filePath,
    title: cleanName(path.basename(filePath)),
    chapters: [{ kind: 'archive', file: filePath, name: path.basename(filePath) }],
  };
}

function regularArchive(entry, full) {
  if (!isArchive(entry.name)) return false;
  if (!entry.symlink) return entry.file;
  // Keep working standalone archive links, excluding broken links, loops
  // and non-file targets that can never be opened as a book.
  try { return fs.statSync(full).isFile(); } catch { return false; }
}

export function scan() {
  model = new Map();
  const warnings = new Set();
  // A separate Komado window may have edited the saved roots since launch.
  for (const libPath of refreshConfig().localLibraryPaths || []) {
    const abs = path.resolve(expandHome(libPath));
    for (const entry of naturalSort(listDir(abs, warnings), (e) => e.name)) {
      const full = path.join(abs, entry.name);
      const built = entry.directory
        ? buildMangaFromDir(full, warnings)
        : regularArchive(entry, full) ? buildMangaFromArchive(full) : null;
      if (built) model.set(built.mangaId, built);
    }
  }
  scanWarnings = [...warnings];
  return model;
}

function ensureModel() {
  if (!model) scan();
  return model;
}

function toManga(built) {
  return makeManga({
    source: id,
    id: built.mangaId,
    title: built.title,
    status: 'local',
    chaptersCount: built.chapters.length,
    language: getConfig().language,
    raw: { path: built.mangaId },
  });
}

export async function search(query, { offset = 0, limit = 1000 } = {}) {
  // Reopening or retrying should notice a reconnected drive. Appending a
  // results page must keep the existing order and warnings for this scan.
  if (offset === 0) scan();
  else ensureModel();
  const q = (query || '').toLowerCase();
  let list = [...model.values()];
  if (q) list = list.filter((b) => b.title.toLowerCase().includes(q));
  list.sort((a, b) => naturalCompare(a.title, b.title));
  const data = list.slice(offset, offset + limit).map(toManga);
  return envelope(data, {
    pagination: paginate({ offset, limit, total: list.length }),
    meta: { source: id, query, warnings: [...scanWarnings] },
  });
}

export async function getManga(mangaId) {
  ensureModel();
  const built = model.get(mangaId);
  if (!built) throw new NotFoundError(`Local manga not found: ${mangaId}`);
  return toManga(built);
}

export async function listChapters(mangaId, { offset = 0, limit = 100_000 } = {}) {
  ensureModel();
  const built = model.get(mangaId);
  if (!built) throw new NotFoundError(`Local manga not found: ${mangaId}`);
  const mangaKey = globalKey(id, mangaId);
  const data = built.chapters.map((ch, i) =>
    makeChapter({
      source: id,
      // Paths are opaque but stable across sorting changes. Positional ids made
      // an inserted/renamed folder silently redirect saved progress to whatever
      // chapter inherited its old array index.
      id: localChapterId(mangaId, ch),
      mangaKey,
      number: built.chapters.length > 1 ? String(i + 1) : null,
      title: cleanName(ch.name),
      raw: ch,
    }),
  );
  return envelope(data.slice(offset, offset + limit), {
    pagination: paginate({ offset, limit, total: data.length }),
    meta: { source: id, mangaId },
  });
}

export async function getPages(chapterId) {
  ensureModel();
  // A literal "#path:" can be part of a Linux folder name. Only the last
  // hash identifies the suffix for either ID format.
  const hash = chapterId.lastIndexOf('#');
  const mangaId = chapterId.slice(0, hash);
  const suffix = chapterId.slice(hash + 1);
  const built = model.get(mangaId);
  if (!built) throw new NotFoundError(`Local manga not found: ${mangaId}`);
  // Accept legacy `mangaId#index` ids for an already-open v0.1.6 reader, but
  // listChapters only emits stable path ids. Old saved positional progress will
  // therefore enter Continue Reading's explicit recovery flow once.
  const ch = /^\d+$/.test(suffix)
    ? built.chapters[Number(suffix)]
    : built.chapters.find(candidate => localChapterId(mangaId, candidate) === chapterId);
  if (!ch) throw new NotFoundError(`Chapter not found: ${chapterId}`);

  if (ch.kind === 'dir') {
    const files = naturalSort(
      listDir(ch.dir).filter((e) => e.file && isPageImage(e.name)).map((e) => e.name),
    );
    // A directory stat detects page additions and replacements without a
    // filesystem round trip per image. Editing an existing file in place
    // can leave its cached artwork visible until the reader is reopened.
    const revision = localRevision(fs.statSync(ch.dir, { bigint: true }));
    return files.map((name, index) => ({ index, kind: 'file', file: path.join(ch.dir, name), revision }));
  }
  const { names, revision } = await listArchiveImages(ch.file);
  return names.map((entry, index) => ({ index, kind: 'archive', file: ch.file, entry, revision }));
}

export async function loadPageBuffer(page) {
  if (page.kind === 'file') return readRegularFile(page.file);
  if (page.kind === 'archive') return readArchiveEntry(page.file, page.entry);
  throw new NotFoundError('Unknown local page descriptor');
}
