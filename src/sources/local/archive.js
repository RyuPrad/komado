import AdmZip from 'adm-zip';
import { naturalSort } from '../../lib/natsort.js';
import { withRegularFile } from './file.js';

const IMAGE_RE = /\.(jpe?g|png|gif|webp|bmp|avif)$/i;

// Finder metadata retains the original extension, but isn't an image or
// archive. Check both separators because ZIP and RAR writers use either.
export const isMetadata = name => /(?:^|[\\/])(?:__MACOSX(?:[\\/]|$)|\._)/.test(name);
export const isPageImage = name => IMAGE_RE.test(name) && !isMetadata(name);
export const isArchive = (name) => /\.(cbz|zip|cbr|rar)$/i.test(name);
export const isRar = (name) => /\.(cbr|rar)$/i.test(name);
export const localRevision = info => [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');

// Parsing an archive is expensive, but an offline drive or replacement
// upload can put a different book at the same path. Recheck before listing
// or reading. Publish the promise first so a late RAR load cannot replace a
// newer revision and a failed open remains retryable.
function archiveOpener(limit, load) {
  const cache = new Map();
  return filePath => withRegularFile(filePath, async (handle, info) => {
    const revision = localRevision(info);
    const existing = cache.get(filePath);
    if (existing?.revision === revision) return existing.pending;
    const pending = handle.readFile().then(load).then(archive => ({ archive, revision }));
    cache.set(filePath, { revision, pending });
    if (cache.size > limit) cache.delete(cache.keys().next().value);
    try { return await pending; }
    catch (err) {
      if (cache.get(filePath)?.pending === pending) cache.delete(filePath);
      throw err;
    }
  });
}

// ---- ZIP / CBZ ----
function regularZipMember(entry) {
  // Unix ZIP symlinks store the target's name as their data. Only a
  // regular file or a member with unspecified type can contain artwork.
  const type = (entry.attr >>> 16) & 0o170000;
  return !entry.isDirectory && !(entry.attr & 0x10) && (type === 0 || type === 0o100000);
}

const openZip = archiveOpener(8, bytes => {
  // AdmZip.getEntry(string) normalizes the path. A literal "./1.png" can
  // then resolve to a different member or none at all. Index the actual
  // members once and keep reads in memory, never extracting names to disk.
  const pages = new Map();
  for (const entry of new AdmZip(bytes).getEntries()) {
    if (regularZipMember(entry) && isPageImage(entry.entryName)) pages.set(entry.entryName, entry);
  }
  return pages;
});
async function listZipImages(filePath) {
  const { archive, revision } = await openZip(filePath);
  return { names: naturalSort(archive.keys()), revision };
}
async function readZipEntry(filePath, entryName) {
  const entry = (await openZip(filePath)).archive.get(entryName);
  if (!entry) throw new Error(`Entry not found in archive: ${entryName}`);
  return entry.getData();
}

// ---- RAR / CBR (node-unrar-js - WASM, loaded lazily on first use) ----
let unrarPromise = null;
const getUnrar = () => (unrarPromise ??= import('node-unrar-js'));

const openRar = archiveOpener(4, async buf => {
  const { createExtractorFromData } = await getUnrar();
  return createExtractorFromData({
    data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
  });
});
async function listRarImages(filePath) {
  const { archive: extractor, revision } = await openRar(filePath);
  const names = [];
  for (const header of extractor.getFileList().fileHeaders) {
    if (!header.flags.directory && isPageImage(header.name)) names.push(header.name);
  }
  return { names: naturalSort(names), revision };
}
async function readRarEntry(filePath, entryName) {
  const { archive: extractor } = await openRar(filePath);
  const [file] = [...extractor.extract({ files: [entryName] }).files];
  if (!file?.extraction) throw new Error(`Failed to extract from RAR: ${entryName}`);
  return Buffer.from(file.extraction);
}

// ---- Unified async API (callers don't care about the container format) ----
export async function listArchiveImages(filePath) {
  return isRar(filePath) ? listRarImages(filePath) : listZipImages(filePath);
}
export async function readArchiveEntry(filePath, entryName) {
  return isRar(filePath) ? readRarEntry(filePath, entryName) : readZipEntry(filePath, entryName);
}
