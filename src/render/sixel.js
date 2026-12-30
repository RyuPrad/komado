import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { withTempImage, capturedChafaArgs } from './chafa.js';

const execFileAsync = promisify(execFile);

// Fallback cell pixel size when the terminal didn't report one.
const DEFAULT_CELL_W = 10;
const DEFAULT_CELL_H = 20;

// Encode an already-correctly-sized image to sixel at its NATIVE pixel
// resolution. --exact-size + font-ratio 1/1 makes chafa emit ~1 image px → 1
// sixel px, so the displayed size is exactly what we sized the image to - no
// dependence on chafa guessing the terminal's cell size through a pipe.
//
// `colors` (optional) maps to chafa's --colors MODE ('full' | '240' | '16' |
// '8' | '2' | 'none'). Omit it to use chafa's default (full). The viewer's
// motion-quality path passes '16' for glide frames: on manga content that cuts
// sixel byte size ~4-16x (a 1.3MB color page -> ~290KB, a 3.7MB gray page ->
// ~230KB) at constant display size, which is the difference between ~7fps and
// ~40fps on a slow terminal pixel pipeline. Landing frames use the default
// (full color) for a crisp image at rest.
async function encodeChafa(buffer, { format = 'sixel', colors } = {}) {
  const { stdout } = await withTempImage(buffer, (file) =>
    execFileAsync(
      'chafa',
      [
        ...capturedChafaArgs(),
        '--format', format, '--exact-size', 'on',
        '--font-ratio', '1/1', '--animate', 'off',
        ...(colors ? ['--colors', colors] : []),
        file,
      ],
      { maxBuffer: 256 * 1024 * 1024, encoding: 'buffer' },
    ),
  );
  return stdout; // Buffer of sixel/kitty bytes
}

// Fit mode needs the same unpadded sixel geometry as the scrollable reader.
// Kitty has its own framing and passes through byte-for-byte.
export async function encodePixels(buffer, { format = 'sixel', colors } = {}) {
  if (format !== 'sixel') return encodeChafa(buffer, { format, colors });
  const page = await encodeSixelPage(buffer, { colors });
  return sliceSixelPage(page, { startBand: 0, numBands: page.bands.length }).sixel;
}

// Scale a page to the full viewport width ONCE. In 'width' mode the same scaled
// page is windowed for every vertical scroll position, so doing the decode+resize
// here (and caching the result in the caller) keeps it off the per-keypress path.
// Returns { buffer, width, height } with the real scaled pixel dimensions.
export async function scalePage(buffer, { cols, cellW }) {
  const viewW = Math.max(1, Math.round(cols * (cellW || DEFAULT_CELL_W)));
  const { data, info } = await sharp(buffer)
    .rotate() // honor EXIF before resize; generated PNGs no longer carry orientation
    .resize({ width: viewW })
    .png()
    .toBuffer({ resolveWithObject: true }); // dims come with the encode - no second decode
  return { buffer: data, width: info.width || viewW, height: info.height || 0 };
}

// Resize/crop a page to the exact viewport pixel rectangle.
//   mode 'fit'   → whole page fits inside cols×rows cells
//   mode 'width' → full terminal width, vertical window at cell offset `scroll`
// Pass a pre-scaled page (`scaled` from scalePage) in 'width' mode to skip the
// per-scroll resize; without it the page is scaled inline.
// Returns { buffer, maxScroll, scroll, imageRows } - scroll clamped to range,
// imageRows = the rendered image's height in cells (so the caller can erase any
// rows below it instead of clearing the whole screen).
export async function prepareImage(buffer, { mode, cols, rows, scroll = 0, cellW, cellH, scaled = null }) {
  const ch = cellH || DEFAULT_CELL_H;
  const viewW = Math.max(1, Math.round(cols * (cellW || DEFAULT_CELL_W)));
  const viewH = Math.max(1, Math.round(rows * ch));

  if (mode === 'fit') {
    const { data, info } = await sharp(buffer)
      .rotate()
      .resize({ width: viewW, height: viewH, fit: 'inside', withoutEnlargement: false })
      .png()
      .toBuffer({ resolveWithObject: true });
    return { buffer: data, maxScroll: 0, scroll: 0, imageRows: Math.ceil((info.height || viewH) / ch) };
  }

  // mode 'width': scale to full width (reuse `scaled` when scrolling), then
  // extract a vertical window.
  const page = scaled || (await scalePage(buffer, { cols, cellW }));
  const scaledH = page.height || viewH;

  const maxScrollPx = Math.max(0, scaledH - viewH);
  const maxScroll = Math.ceil(maxScrollPx / ch);
  const clamped = Math.max(0, Math.min(scroll, maxScroll));
  const top = Math.min(maxScrollPx, clamped * ch);
  const cropH = Math.max(1, Math.min(viewH, scaledH - top));

  const out = await sharp(page.buffer)
    .extract({ left: 0, top: Math.round(top), width: page.width, height: Math.round(cropH) })
    .png()
    .toBuffer();
  return { buffer: out, maxScroll, scroll: clamped, imageRows: Math.ceil(Math.round(cropH) / ch) };
}

// ---- Sliceable sixel page (smooth vertical scrolling) ----------------------
// Re-encoding the viewport on every scroll step is the real bottleneck (~90ms of
// chafa + ~50ms of sharp per frame). But sixel is laid out as a fixed palette
// defined UP FRONT followed by independent 6px-tall bands, each of which
// re-selects its own colours. So we encode the whole page to sixel ONCE, then
// window the pre-encoded bands per frame - a string slice, not a re-encode.
// (Verified against chafa 1.14: every palette entry precedes the first band and
// every band starts with a colour select, so any band range stands alone.)
const BAND_PX = 6;

export function parseSixelPage(raw, { width, height } = {}) {
  const dcsStart = raw.indexOf('\x1bP');
  if (dcsStart < 0) throw new Error('no sixel DCS found in encoder output');
  const stEnd = raw.indexOf('\x1b\\', dcsStart);
  const payload = raw.slice(dcsStart, stEnd < 0 ? undefined : stEnd);

  const qi = payload.indexOf('q'); // the DCS intro (ESC P <params> q) ends at 'q'
  const intro = qi >= 0 ? payload.slice(0, qi + 1) : '\x1bPq';
  let rest = payload.slice(intro.length);

  const rasterM = rest.match(/^"(\d+);(\d+);(\d+);(\d+)/);
  const raster = rasterM
    ? { pan: rasterM[1], pad: rasterM[2], ph: rasterM[3] }
    : { pan: '1', pad: '1', ph: '0' };
  if (rasterM) rest = rest.slice(rasterM[0].length);
  if (width && width < Number(raster.ph)) raster.ph = String(width);

  // The palette is defined entirely up front; the bands follow, separated by '-'.
  const palette = rest.match(/^((?:#\d+;2;\d+;\d+;\d+)*)/)?.[1] ?? '';
  const rawBands = rest.slice(palette.length).split('-');
  while (rawBands.length && rawBands[rawBands.length - 1] === '') rawBands.pop();
  // chafa 1.18 pads to cell boundaries even with --exact-size on (e.g.
  // 444px -> 480px). Use the prepared image bounds instead of looking for
  // blank lines, since actual page margins must stay part of the image.
  const actualHeight = Math.min(height || Infinity, Number(rasterM?.[4]) || Infinity, rawBands.length * BAND_PX);
  rawBands.length = Math.ceil(actualHeight / BAND_PX);

  // chafa omits a band's leading colour select when it equals the previous
  // band's last colour (the register carries across '-'). For a band to be the
  // TOP of a sliced window it must re-select that colour itself, so prepend the
  // carried register wherever it's missing - making every band self-contained.
  let carry = '0'; // sixel's default colour register
  const bands = rawBands.map((b) => {
    const fixed = b.startsWith('#') ? b : `#${carry}${b}`;
    const sels = fixed.match(/#(\d+)/g);
    if (sels) carry = sels[sels.length - 1].slice(1);
    return fixed;
  });

  return { intro, raster, palette, bands, height: actualHeight };
}

// Encode a full page to a parsed, sliceable sixel (one chafa call per page).
// `colors` (optional) is forwarded to encodePixels; the motion-quality glide
// path passes '16' for a smaller, lower-fidelity encode.
export async function encodeSixelPage(buffer, { colors } = {}) {
  const raw = (await encodeChafa(buffer, { format: 'sixel', colors })).toString('latin1');
  // scalePage and prepareImage always produce PNGs. Read the fixed IHDR
  // fields directly to avoid a second sharp decode or metadata operation.
  const size = buffer.length >= 24 && buffer.readUInt32BE(0) === 0x89504e47
    && buffer.toString('ascii', 12, 16) === 'IHDR'
    ? { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
    : undefined;
  return parseSixelPage(raw, size);
}

// Compose a complete sixel image from a band window (sub-millisecond). Pv is
// rewritten to the window height; the palette/intro are reused verbatim.
// Returns { sixel: Buffer, startBand, bands, numBands, height }. `bands` remains
// the total page length; numBands/height describe the actual clamped window.
export function sliceSixelPage(page, { startBand, numBands }) {
  const total = page.bands.length;
  const k = Math.max(1, Math.min(numBands, total));
  const start = Math.max(0, Math.min(startBand, total - k));
  const body = page.bands.slice(start, start + k).join('-');
  const r = page.raster;
  const height = Math.min(k * BAND_PX, page.height - start * BAND_PX);
  const str = `${page.intro}"${r.pan};${r.pad};${r.ph};${height}${page.palette}${body}\x1b\\`;
  return { sixel: Buffer.from(str, 'latin1'), startBand: start, bands: total, numBands: k, height };
}
