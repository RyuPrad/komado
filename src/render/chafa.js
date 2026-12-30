import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { open, unlink } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { paths, cacheDirectoryAvailable, ensureCacheDir } from '../config.js';
import { isPersistenceDisabled } from '../state/store.js';
import { detectCapabilities } from './detect.js';
import { orientedSize } from './geometry.js';

const execFileAsync = promisify(execFile);

// Newer chafa can open the controlling tty even with piped stdio, stealing
// reader input during a prefetch or resize. We already probed and sized the
// viewport. Check flag support once, since chafa 1.14 rejects --probe.
let probeArgs;
export function capturedChafaArgs() {
  if (!probeArgs) {
    const help = spawnSync('chafa', ['--help'], { encoding: 'utf8', timeout: 1500 });
    probeArgs = /--probe[= ]/.test(help.stdout || '') ? ['--probe', 'off'] : [];
  }
  return probeArgs;
}

async function withTempImage(buffer, fn) {
  if (isPersistenceDisabled() || !ensureCacheDir()) {
    throw Error('Cache folder unavailable. Check the folder and its permissions.');
  }
  const file = path.join(
    paths.cacheDir,
    `chafa-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.png`,
  );
  // Only remove a file we exclusively created, even if the write stops
  // halfway through (for example when the device runs out of space).
  const handle = await open(file, 'wx', 0o600);
  try {
    try { await handle.writeFile(buffer); } finally { await handle.close(); }
    return await fn(file);
  } finally {
    if (cacheDirectoryAvailable()) await unlink(file).catch(() => {});
  }
}

// Cell-based symbol output (truecolor ANSI). Compatible with Ink's <Text>
// layout, so the reader can scroll it like the half-block output. We size the
// box to the image's natural aspect to avoid chafa padding the result.
export async function renderChafaSymbols(buffer, { cols = 80, maxRows } = {}) {
  const meta = await sharp(buffer).metadata();
  const { width, height } = orientedSize(meta);
  const aspect = height / width;
  cols = Math.max(1, Math.floor(cols));
  const naturalRows = Math.max(1, Math.round((aspect * cols) / 2)); // cells are ~2x tall
  const rows = maxRows > 0 ? Math.min(naturalRows, Math.max(1, Math.floor(maxRows))) : naturalRows;
  // Normalize before chafa so decoder-specific EXIF handling cannot disagree
  // with our fit geometry. The PNG has no orientation tag to apply twice.
  const image = meta.orientation >= 2 && meta.orientation <= 8
    ? await sharp(buffer).rotate().png().toBuffer()
    : buffer;

  const stdout = await withTempImage(image, (file) =>
    execFileAsync(
      'chafa',
      [...capturedChafaArgs(), '--format', 'symbols', '--colors', 'full', '--size', `${cols}x${rows}`, file],
      { maxBuffer: 96 * 1024 * 1024 },
    ).then((r) => r.stdout),
  );

  const lines = stdout.replace(/\n+$/, '').split('\n');
  return { lines, cols, rows: lines.length };
}

// Fullscreen one-shot: print straight to the inherited TTY so chafa can probe
// the real terminal and auto-select kitty > sixel > symbols. Used by the
// reader's "high-fidelity" toggle. Returns false if chafa is unavailable.
export function spawnChafaToTerminal(file, { cols, rows } = {}) {
  if (!detectCapabilities().chafa) return false;
  const args = ['--colors', 'full'];
  if (cols && rows) args.push('--size', `${cols}x${rows}`);
  args.push(file);
  const res = spawnSync('chafa', args, { stdio: ['ignore', 'inherit', 'inherit'] });
  return res.status === 0;
}

export { withTempImage };
