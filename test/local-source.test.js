import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { execSync, execFileSync } from 'node:child_process';
import sharp from 'sharp';
import AdmZip from 'adm-zip';
import { getConfig, setConfig } from '../src/state/store.js';
import * as local from '../src/sources/local/index.js';

const scratch = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const root = mkdtempSync(join(tmpdir(), 'komado-local-'));
  vi.stubEnv('KOMADO_HOME', join(root, 'home'));
  return root;
});
afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(scratch, { recursive: true, force: true });
});

// Detect the rar creator at collection time so the CBR case can be skipped on CI.
let hasRar = false;
try {
  execSync('command -v rar', { stdio: 'ignore' });
  hasRar = true;
} catch {
  /* rar not installed - CBR test skipped */
}

const fixtures = path.join(scratch, 'library');
const png = (rgb) => sharp({ create: { width: 40, height: 60, channels: 3, background: rgb } }).png().toBuffer();
const PAGES = ['1.png', '2.png', '10.png']; // 10 last → exercises natural sort

beforeAll(async () => {
  // folder-manga with one image-folder chapter
  const folderCh = path.join(fixtures, 'Folder Manga', 'Chapter 1');
  fs.mkdirSync(folderCh, { recursive: true });
  for (const n of PAGES) fs.writeFileSync(path.join(folderCh, n), await png({ r: 220, g: 220, b: 220 }));

  // Multi-chapter fixture used to prove ids do not change when sorting changes.
  for (const name of ['Chapter 2', 'Chapter 10']) {
    const dir = path.join(fixtures, 'Stable Manga', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '1.png'), await png({ r: 80, g: 90, b: 100 }));
  }

  // standalone .cbz
  const zip = new AdmZip();
  for (const n of PAGES) zip.addFile(n, await png({ r: 100, g: 150, b: 200 }));
  zip.writeZip(path.join(fixtures, 'Zip Manga.cbz'));

  // standalone .cbr (only if rar is available)
  if (hasRar) {
    const rarSrc = path.join(scratch, 'rar-src');
    fs.mkdirSync(rarSrc, { recursive: true });
    for (const n of PAGES) fs.writeFileSync(path.join(rarSrc, n), await png({ r: 30, g: 40, b: 50 }));
    execFileSync('rar', ['a', '-idq', '-ep', path.join(fixtures, 'Rar Manga.cbr'), ...PAGES], { cwd: rarSrc });
  }

  setConfig({ localLibraryPaths: [fixtures] });
  local.scan();
});

describe('local source', () => {
  it('scans folders and archives as manga', async () => {
    const titles = (await local.search('')).data.map((m) => m.title);
    expect(titles).toContain('Folder Manga');
    expect(titles).toContain('Zip Manga');
    if (hasRar) expect(titles).toContain('Rar Manga');
  });

  it('reads a folder chapter in natural page order', async () => {
    const manga = (await local.search('Folder')).data[0];
    const chapter = (await local.listChapters(manga.id)).data[0];
    const pages = await local.getPages(chapter.id);
    expect(pages.map((p) => path.basename(p.file))).toEqual(PAGES);
    expect((await local.loadPageBuffer(pages[0])).length).toBeGreaterThan(0);
  });

  it('reads .cbz entries', async () => {
    const manga = (await local.search('Zip')).data[0];
    const chapter = (await local.listChapters(manga.id)).data[0];
    const pages = await local.getPages(chapter.id);
    expect(pages.map((p) => p.entry)).toEqual(PAGES);
    expect((await local.loadPageBuffer(pages[0])).length).toBeGreaterThan(0);
  });

  // CVE-2026-39244 (GHSA-xcpc-8h2w-3j85): adm-zip < 0.6.0 allocated whatever
  // uncompressed size an entry's headers declared, so a ~120-byte CBZ could demand
  // ~4GB. Fixed versions size the read from the data actually present. 256 MiB is
  // enough to tell them apart: a regressed dependency allocates it and then fails
  // its CRC check in well under a second, instead of OOMing the runner.
  it('reads a CBZ entry by its real size, not a forged header size', async () => {
    const page = await png({ r: 1, g: 2, b: 3 });
    const zip = new AdmZip();
    zip.addFile('p.png', page);
    const bytes = zip.toBuffer();
    const forged = 256 * 1024 * 1024;
    bytes.writeUInt32LE(forged, bytes.indexOf(Buffer.from('PK\x03\x04', 'latin1')) + 22); // local header
    bytes.writeUInt32LE(forged, bytes.indexOf(Buffer.from('PK\x01\x02', 'latin1')) + 24); // central directory
    // Outside the scanned library so no other test sees it.
    const file = path.join(scratch, 'forged-size.cbz');
    fs.writeFileSync(file, bytes);
    try {
      const data = await local.loadPageBuffer({ index: 0, kind: 'archive', file, entry: 'p.png' });
      expect(data.equals(page)).toBe(true);
    } finally {
      fs.rmSync(file, { force: true });
    }
  });

  it.runIf(hasRar)('reads .cbr entries via node-unrar-js', async () => {
    const manga = (await local.search('Rar')).data[0];
    const chapter = (await local.listChapters(manga.id)).data[0];
    const pages = await local.getPages(chapter.id);
    expect(pages.map((p) => p.entry)).toEqual(PAGES);
    expect((await local.loadPageBuffer(pages[0])).length).toBeGreaterThan(0);
  });

  it('keeps chapter ids stable when a new folder changes natural-sort positions', async () => {
    const manga = (await local.search('Stable Manga')).data[0];
    const before = (await local.listChapters(manga.id)).data;
    const idsByTitle = new Map(before.map((ch) => [ch.title, ch.id]));

    const inserted = path.join(fixtures, 'Stable Manga', 'Chapter 1');
    fs.mkdirSync(inserted, { recursive: true });
    fs.writeFileSync(path.join(inserted, '1.png'), await png({ r: 10, g: 20, b: 30 }));
    local.scan();
    const after = (await local.listChapters(manga.id)).data;

    expect(after.find((ch) => ch.title === 'Chapter 2').id).toBe(idsByTitle.get('Chapter 2'));
    expect(after.find((ch) => ch.title === 'Chapter 10').id).toBe(idsByTitle.get('Chapter 10'));
    expect((await local.getPages(idsByTitle.get('Chapter 2')))).toHaveLength(1);
  });
});

describe('library availability', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    setConfig({ localLibraryPaths: [fixtures] });
    local.scan();
  });

  it('reloads replaced CBZs and refuses stale entries when a book vanishes or is damaged', async () => {
    const root = path.join(scratch, 'archives');
    fs.mkdirSync(root);
    const file = path.join(root, 'Revision.cbz');
    const replacement = file + '.new';
    const write = (name, images) => {
      const zip = new AdmZip();
      for (const [entry, bytes] of Object.entries(images)) zip.addFile(entry, bytes);
      fs.writeFileSync(name, zip.toBuffer());
    };
    const old = await png({ r: 30, g: 20, b: 10 });
    const updated = await png({ r: 20, g: 30, b: 40 });
    write(file, { '1.png': old });
    setConfig({ localLibraryPaths: [root] });
    const manga = (await local.search('')).data[0];
    const chapter = (await local.listChapters(manga.id)).data[0];
    const pages = () => local.getPages(chapter.id);
    const first = (await pages())[0];
    expect(await local.loadPageBuffer(first)).toEqual(old);
    expect((await pages())[0].revision).toBe(first.revision);

    write(replacement, { '1.png': updated, '2.png': old });
    fs.renameSync(replacement, file);
    const changed = await pages();
    expect(changed).toHaveLength(2);
    expect(changed[0].revision).not.toBe(first.revision);
    expect(await local.loadPageBuffer(first)).toEqual(updated);
    fs.writeFileSync(file, 'corrupt archive');
    await expect(pages()).rejects.toThrow();
    write(file, {});
    expect(await pages()).toEqual([]);
    await expect(local.loadPageBuffer(first)).rejects.toThrow(/Entry not found/);
    fs.renameSync(file, replacement);
    await expect(pages()).rejects.toMatchObject({ code: 'ENOENT' });
    write(file, { '1.png': old });
    expect(await local.loadPageBuffer(first)).toEqual(old);
  });

  it('sorts archive and folder chapters together, including legacy IDs with literal # characters', async () => {
    const root = path.join(scratch, 'mixed-formats');
    const manga = path.join(root, process.platform === 'win32' ? '月 #1' : '月 #path:1');
    const folder = path.join(manga, 'Chapter 10');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, '2.png'), 'page');
    fs.writeFileSync(path.join(folder, '._2.png'), 'metadata');
    const zip = new AdmZip();
    zip.addFile('1.png', Buffer.from('archived'));
    zip.writeZip(path.join(manga, 'Chapter 2.cbz'));
    fs.writeFileSync(path.join(manga, '._Chapter 2.cbz'), 'metadata');
    setConfig({ localLibraryPaths: [root] });
    await local.search('');
    const chapters = (await local.listChapters(manga)).data;
    expect(chapters.map(c => c.title)).toEqual(['Chapter 2', 'Chapter 10']);
    const folderPages = await local.getPages(chapters[1].id);
    expect(folderPages).toHaveLength(1);
    expect(await local.getPages(manga + '#1')).toEqual(folderPages);
    await expect(local.getPages(manga + '#')).rejects.toThrow(/Chapter not found/);
    fs.writeFileSync(path.join(folder, '1.png'), 'new first page');
    fs.utimesSync(folder, 946684800, 946684800);
    const updated = await local.getPages(chapters[1].id);
    expect(updated.map(p => path.basename(p.file))).toEqual(['1.png', '2.png']);
    expect(updated[0].revision).not.toBe(folderPages[0].revision);
    fs.renameSync(updated[0].file, updated[0].file + '.gone');
    await expect(local.loadPageBuffer(updated[0])).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reads literal ZIP member names without normalizing paths or exposing Finder metadata', async () => {
    const root = path.join(scratch, 'zip-names');
    fs.mkdirSync(root);
    const outside = path.join(scratch, 'outside.png');
    fs.writeFileSync(outside, 'disk data');
    const zip = new AdmZip();
    const names = [
      './page.png', 'page.png', 'photos/../here.png', '月 #1/10.JPEG',
      '../outside.png', '..\\outside.png', outside, 'line\nfeed\x1b[73m.png',
    ];
    const extras = ['__MACOSX/book/1.jpg', 'book/._2.jpg', 'notes.txt'];
    for (const [i, name] of [...names, ...extras].entries()) {
      // Assignment preserves literal names that addFile normally canonicalizes.
      zip.addFile(i + '.png', Buffer.from(name)).entryName = name;
    }
    zip.addFile('link.png', Buffer.from('../outside.png')).attr = (0o120777 << 16) >>> 0;
    zip.addFile('directory.png', Buffer.alloc(0)).attr = 0x10;
    const file = path.join(root, 'Book.cbz');
    zip.writeZip(file);
    setConfig({ localLibraryPaths: [root] });
    await local.search('');
    const chapter = (await local.listChapters(file)).data[0];
    const pages = await local.getPages(chapter.id);
    expect(pages.map(page => page.entry).sort()).toEqual([...names].sort());
    for (const page of pages) expect((await local.loadPageBuffer(page)).toString()).toBe(page.entry);
    expect(fs.readdirSync(root)).toEqual(['Book.cbz']);
    expect(fs.readFileSync(outside, 'utf8')).toBe('disk data');
  });

  it.runIf(process.platform !== 'win32')('preserves unusual Unicode and controls without aliasing invalid byte names', async () => {
    const root = path.join(scratch, 'byte-names');
    const title = '月 #path:1\n\x1b[73m📖';
    const dir = path.join(root, title);
    fs.mkdirSync(dir, { recursive: true });
    const name = 'page\r\u008b\u2028.png';
    fs.writeFileSync(path.join(dir, name), 'unusual');
    fs.writeFileSync(path.join(dir, '\ufffd.png'), 'literal replacement');
    const invalid = Buffer.concat([Buffer.from(dir + '/'), Buffer.from([0xff]), Buffer.from('.png')]);
    fs.writeFileSync(invalid, 'invalid byte name');
    try {
      setConfig({ localLibraryPaths: [root] });
      const result = await local.search('');
      expect(result.data.map(m => m.title)).toEqual([title]);
      expect(result.meta.warnings).toHaveLength(1);
      expect(result.meta.warnings[0]).toContain('non-UTF-8');
      expect(result.meta.warnings[0]).not.toContain('\n');
      expect(result.meta.warnings[0]).not.toContain('\x1b');
      const chapter = (await local.listChapters(dir)).data[0];
      const pages = await local.getPages(chapter.id);
      expect(pages).toHaveLength(2);
      expect(pages.map(p => path.basename(p.file)).sort()).toEqual([name, '\ufffd.png'].sort());
      const loaded = await Promise.all(pages.map(async p => (await local.loadPageBuffer(p)).toString()));
      expect(loaded.sort()).toEqual(['literal replacement', 'unusual']);
    } finally {
      fs.unlinkSync(invalid);
    }
  });

  it.runIf(process.platform !== 'win32')('skips non-file archives and handles a page replaced by a FIFO without blocking', async () => {
    const root = path.join(scratch, 'special-files');
    const folder = path.join(root, 'Images');
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, '1.png');
    fs.writeFileSync(file, 'ordinary page');
    const pipe = path.join(root, 'pipe.cbz');
    execFileSync('mkfifo', [pipe]);
    fs.symlinkSync('missing.cbz', path.join(root, 'missing-link.cbz'));
    fs.symlinkSync('loop.zip', path.join(root, 'loop.zip'));
    fs.symlinkSync(pipe, path.join(root, 'pipe-link.cbz'));
    fs.symlinkSync(path.join(fixtures, 'Zip Manga.cbz'), path.join(root, 'Working.cbz'));
    setConfig({ localLibraryPaths: [root] });
    expect((await local.search('')).data.map(m => m.title)).toEqual(['Images', 'Working']);
    const chapter = (await local.listChapters(folder)).data[0];
    const page = (await local.getPages(chapter.id))[0];
    fs.renameSync(pipe, file);
    // A regressed blocking read could wedge a Vitest worker indefinitely.
    // Bound the check in a subprocess with its own timeout.
    const url = new URL('../src/sources/local/index.js', import.meta.url);
    const script = `
      import { loadPageBuffer } from ${JSON.stringify(url.href)};
      for (const kind of ['file', 'archive']) {
        const page = ${JSON.stringify(page)};
        page.kind = kind;
        try { await loadPageBuffer(page); throw Error('unexpected success'); }
        catch (err) { if (!err.message.includes('regular image or archive')) throw err; }
      }
    `;
    execFileSync(process.execPath, ['--input-type=module', '-e', script], { timeout: 3000 });
  });

  it('distinguishes a missing library from an empty one and retries on a fresh search', async () => {
    const root = path.join(scratch, 'removable');
    setConfig({ localLibraryPaths: [root] });
    expect(local.libraryIssue(root)?.label).toBe('Missing folder');
    const missing = await local.search('');
    expect(missing.data).toEqual([]);
    expect(missing.meta.warnings).toEqual([expect.stringContaining(root)]);
    expect(missing.meta.warnings[0]).toMatch(/check the path|reconnect/i);
    expect(getConfig().localLibraryPaths).toEqual([root]);

    fs.mkdirSync(root);
    expect(local.libraryIssue(root)).toBeNull();
    expect(await local.search('')).toMatchObject({ data: [], meta: { warnings: [] } });
    fs.mkdirSync(path.join(root, 'Back online'));
    fs.writeFileSync(path.join(root, 'Back online', '1.png'), await png({ r: 10, g: 20, b: 30 }));
    const online = await local.search('');
    expect(online.data.map(row => row.title)).toEqual(['Back online']);
    const chapter = (await local.listChapters(online.data[0].id)).data[0];
    fs.renameSync(root, root + '-offline');
    await expect(local.getPages(chapter.id)).rejects.toThrow(/Missing folder/);
    expect((await local.search('')).meta.warnings).toHaveLength(1);
    expect(getConfig().localLibraryPaths).toEqual([root]);
  });

  it('keeps readable results and a stable warning list across mixed-root pagination', async () => {
    const file = path.join(fixtures, 'Zip Manga.cbz');
    const missing = path.join(scratch, 'offline');
    setConfig({ localLibraryPaths: [missing, fixtures, file] });
    expect(local.libraryIssue(file)?.label).toBe('Not a folder');
    const first = await local.search('', { limit: 1 });
    expect(first.data).toHaveLength(1);
    expect(first.pagination.hasMore).toBe(true);
    expect(first.meta.warnings).toEqual([expect.stringContaining(missing), expect.stringContaining(file)]);
    fs.mkdirSync(missing);
    const next = await local.search('', { offset: 1, limit: 1 });
    expect(next.data[0].id).not.toBe(first.data[0].id);
    expect(next.meta.warnings).toEqual(first.meta.warnings);
    const fresh = await local.search('Folder');
    expect(fresh.meta.warnings).toEqual([expect.stringContaining('Not a folder')]);
    expect(fresh.data.map(m => m.title)).toEqual(['Folder Manga']);
  });

  it('refreshes roots edited in a second window on a fresh search but not during append', async () => {
    const first = await local.search('', { limit: 1 });
    const config = path.join(scratch, 'home', 'config.json');
    fs.writeFileSync(config, JSON.stringify({ localLibraryPaths: [] }));
    const next = await local.search('', { offset: 1, limit: 1 });
    expect(next.data).toHaveLength(1);
    expect(next.data[0].id).not.toBe(first.data[0].id);
    expect((await local.search('')).data).toEqual([]);
  });

  it('reports denied roots and unavailable subfolders without hiding other titles', async () => {
    // Permissions differ under root and Windows. Simulate the specific
    // directory failures while reading the rest of the real fixture tree.
    const denied = path.join(scratch, 'restricted');
    const unavailable = path.join(fixtures, 'Folder Manga');
    const readdir = fs.readdirSync;
    vi.spyOn(fs, 'readdirSync').mockImplementation((dir, ...args) => {
      if (dir === denied || dir === unavailable) {
        throw Object.assign(new Error('read failed'), { code: dir === denied ? 'EACCES' : 'EIO' });
      }
      return readdir(dir, ...args);
    });
    setConfig({ localLibraryPaths: [denied, fixtures] });
    const result = await local.search('');
    expect(result.meta.warnings[0]).toMatch(/Access denied.*permissions.*restricted/);
    expect(result.meta.warnings[1]).toMatch(/Unavailable.*retry.*Folder Manga/);
    expect(result.data.map(m => m.title)).toContain('Stable Manga');
    expect(result.data.map(m => m.title)).not.toContain('Folder Manga');
  });
});
