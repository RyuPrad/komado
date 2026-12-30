import { getSource } from './sources/index.js';
import { getConfig, setProgress } from './state/store.js';
import { chapterLabel } from './domain/shape.js';
import { encodePixels, prepareImage, scalePage, encodeSixelPage, sliceSixelPage } from './render/sixel.js';
import { renderStatusBar, hintLine } from './render/statusbar.js';
import { createKeyTokenizer } from './lib/keys.js';
import { actionFor, keyLabel, rawKey } from './lib/shortcuts.js';
import { anchoredTop, pageRenderId, panelOffset, readerMouse, readerPanel, resolvePageIndex, scrollAnchor } from './lib/reader.js';
import { easeToward } from './lib/motion.js';
import { sanitizeTerminalText, truncateWidth } from './lib/text.js';
import { logger } from './lib/logger.js';

const ESC = '\x1b';

// Synchronized-update markers (DEC private mode 2026). Wrapping a frame makes a
// supporting terminal present it atomically - so the strip-scroll's "scroll the
// region, then repaint the freed strip" can't flash a blank strip at the leading
// edge. Ignored (harmless) on terminals that don't implement it.
const SYNC_BEGIN = Buffer.from(`${ESC}[?2026h`, 'latin1');
const SYNC_END = Buffer.from(`${ESC}[?2026l`, 'latin1');

// A self-contained, raw-mode page reader that renders pages as sixel/kitty
// pixels. It fully owns the terminal (Ink is unmounted before this runs), so
// there's no cell layout to fight. Returns the route Ink should resume at.
export async function runViewer({ sourceId, manga, chapters, chapterIndex, startPage = 0, caps = {}, monitor }) {
  const source = getSource(sourceId);
  const { stdin, stdout } = process;
  const format = caps.kitty ? 'kitty' : 'sixel';
  const cfg = getConfig();
  const label = (action) => keyLabel(action, cfg, 'pixel', true);
  const mouse = readerMouse(cfg);
  const viewer = new AbortController();
  const { signal } = viewer;

  let ci = chapterIndex;
  let pi = startPage;
  let scroll = 0;       // current vertical pan (cells; fractional mid-animation)
  let scrollTarget = 0; // where the pan is headed - input moves THIS
  let fitWidth = !cfg.defaultFit;
  let pages = null;
  let lastSaved = null;
  let maxScroll = 0;
  let closed = false;   // teardown flag - stops the animator scheduling writes
  let painted = false;  // the current page and geometry have committed
  let anchor = null;
  let restoring = false;
  let panel = null;
  let offset = 0;
  let statusDirty = false;

  // Scroll-feel instrumentation. Only meaningful when KOMADO_DEBUG=1 (logger
  // gates the writes); in normal use all this collapses to a few no-op field
  // touches. Per gesture we record flush time + bytes by frame kind, then emit
  // ONE summary line on settle so a glance at komado.log shows the bottleneck:
  // high p50 flush  -> lag (terminal pixel pipeline; fix = motion-quality encode)
  // few frames / big dt gaps -> chop (fix = finer steps / easing constants)
  // strip frames = 0 on xterm -> strip-scroll didn't engage (that alone = lag)
  const perf = { t0: 0, frames: 0, strip: 0, glide: 0, full: 0, flushMs: [], bytes: 0, maxFlushMs: 0 };
  function perfBegin() {
    perf.t0 = Date.now(); perf.frames = 0; perf.strip = 0; perf.glide = 0; perf.full = 0;
    perf.flushMs.length = 0; perf.bytes = 0; perf.maxFlushMs = 0;
  }
  function perfFrame(flushMs, bytes, kind) {
    perf.frames += 1;
    perf.bytes += bytes;
    if (kind === 'strip') perf.strip += 1;
    else if (kind === 'glide') perf.glide += 1;
    else perf.full += 1;
    perf.flushMs.push(flushMs);
    if (flushMs > perf.maxFlushMs) perf.maxFlushMs = flushMs;
  }
  function perfEnd(reason) {
    if (!logger.enabled || perf.frames === 0) return;
    const dur = Date.now() - perf.t0;
    const p50 = perf.flushMs.slice().sort((a, b) => a - b)[Math.floor(perf.flushMs.length / 2)];
    const avgBytes = Math.round(perf.bytes / perf.frames);
    // One line per gesture: kind breakdown (strip=cheap delta, glide=low-color
    // motion-quality, full=whole-viewport repaint), p50/max flush (lag signal),
    // avg bytes (cheap-vs-expensive frame signal), achieved fps (chop signal:
    // <30fps reads as visible stepping). `reason` is 'key' | 'wheel' | etc.
    logger.info(
      `pan ${reason}: ${dur}ms ${perf.frames}f (${perf.strip}s/${perf.glide}g/${perf.full}f) `
      + `flush p50=${p50}ms max=${perf.maxFlushMs} avgBytes=${avgBytes} `
      + `=${Math.round((perf.frames * 1000) / Math.max(1, dur))}fps`,
    );
  }

  // Cell/band geometry for strip-scrolling. Sixel bands are 6px tall; the
  // terminal scrolls by whole cells. A "slot" = LCM(6, cellH)px is the
  // smallest shift that's whole in BOTH grids - scrolling by slots lets us
  // move the on-screen pixels with the terminal and repaint only the newly-
  // exposed strip (seam-free), instead of re-sending the entire viewport.
  const cellH = caps.cellH || 20;
  const gcd = (a, b) => (b ? gcd(b, a % b) : a);
  // A cell height inferred from total window pixels can be fractional.
  // Applying Euclid's algorithm to that estimate can turn a single j press
  // into a jump of trillions of cells. Only use strips on an integer grid.
  const grid = Number.isInteger(cellH) ? gcd(6, cellH) : 0;
  const slotBands = grid ? cellH / grid : 1;
  const slotCells = grid ? 6 / grid : 1;
  // Strip frames are ~10x less data than a viewport repaint - THE lag fix for
  // slow pixel pipelines (xterm over WSLg / remote X), but they rely on the
  // terminal scrolling sixel pixels together with the text. Real xterm does
  // (and sets XTERM_VERSION), so it's auto-on there; KOMADO_SCROLL_DELTA=1/0
  // forces it on/off for terminals we can't identify.
  const stripEnv = process.env.KOMADO_SCROLL_DELTA;
  const stripScroll = format === 'sixel' && grid > 0
    && (stripEnv === '1' || (stripEnv !== '0' && !!process.env.XTERM_VERSION));
  let shownTop = null; // top band currently on screen (delta baseline); null ⇒ unknown
  let shownSig = null; // page + geometry the on-screen frame was drawn for

  // Browser-style smooth pan (sixel path): input moves scrollTarget; a frame
  // loop eases `scroll` toward it and draws band-quantized slices, so an
  // animation frame costs a string slice, not an encode. With stripScroll the
  // glide phase additionally stays on the slot grid, so its frames become
  // cheap strip scrolls, and only the final landing is one full repaint.
  // kitty/'fit' re-encode per frame, so they keep the old discrete steps.
  const smoothPan = format === 'sixel' && cfg.smoothScroll !== false && process.env.KOMADO_NO_SMOOTH !== '1';
  const smoothNow = () => smoothPan && fitWidth;
  const TAU_MS = 80;            // easing time constant; settled in ~4τ ≈ 320ms
  const FRAME_MS = 16;          // frame budget; terminal backpressure stretches it
  const SNAP_CELLS = 3 / cellH; // half a sixel band - close enough to land
  const WHEEL_CELLS = 3;        // pan per wheel notch
  const MIN_STEP_BANDS = 2;     // don't render sub-12px ticks (fewer, meatier frames)

  // Per-page caches. draw() runs on every keypress, but the page bytes and the
  // full-width scale are constant within a page - re-doing them per scroll step
  // (a network round-trip per step for remote sources) is what made scrolling
  // crawl. Small promise-keyed LRUs (not single slots) so flipping back a page
  // is instant and the next page can be prefetched; storing PROMISES means a
  // page turn that lands mid-prefetch joins the in-flight work instead of
  // duplicating it. A rejected entry evicts itself so a retry can succeed.
  const rawCache = new Map();    // `${chapterId}:${pi}`                -> Promise<Buffer>
  const scaledCache = new Map(); // `${chapterId}:${pi}:${cols}:${cw}`  -> Promise<scaled page>
  const sixelCache = new Map();  // `${chapterId}:${pi}:${cols}:${cw}`  -> Promise<parsed sixel page>
  // Separate cache for the low-color "motion-quality" glide encode. Kept apart
  // from sixelCache so a glide encode can NEVER evict the precious full-color
  // page (which is what the landing frame and the next page-open need). The two
  // share nothing: a different --colors mode produces a different palette, so
  // the parsed page objects (bands + palette) aren't reusable across tiers.
  const glideCache = new Map();  // `${chapterId}:${pi}:${cols}:${cw}`  -> Promise<16-color page>
  function memo(map, key, max, make) {
    let p = map.get(key);
    if (p) { map.delete(key); map.set(key, p); return p; } // refresh recency
    p = make();
    map.set(key, p);
    p.catch(() => { if (map.get(key) === p) map.delete(key); });
    while (map.size > max) map.delete(map.keys().next().value);
    return p;
  }

  // Render scheduler state: coalesce bursts of keypresses into the fewest draws
  // instead of dropping input mid-draw. `inputSeq` lets a finishing draw detect
  // whether the user moved on while it was rendering.
  let inputSeq = 0;
  let drawing = false;
  let pending = false;
  let needsFullClear = false;
  let drawDone = Promise.resolve(); // settles when the current draw run (incl. coalesced passes) ends

  const size = () => ({
    cols: stdout.columns || 80,
    rows: stdout.rows || 24,
  });
  const tooSmall = ({ cols, rows }) => cols < 20 || rows < 6;

  // The page bytes, fetched once per page (not per scroll step).
  const pageId = state => pageRenderId(state.chapter.id, state.pi, state.page);
  const pageBuffer = state => memo(rawCache, pageId(state), 6, () => source.loadPageBuffer(state.page, { signal }));

  async function decodePage(state, decode) {
    const pending = pageBuffer(state);
    const raw = await pending;
    try {
      return await decode(raw);
    } catch (err) {
      // Reading corrupt bytes can succeed. A failed decode must let the next
      // visit reread a repaired file, without evicting a newer producer.
      const key = pageId(state);
      if (rawCache.get(key) === pending) rawCache.delete(key);
      if (!signal.aborted) {
        try { await source.invalidatePage?.(state.page, raw); } catch { /* retain decode error */ }
      }
      throw err;
    }
  }

  const scaleId = (state, cols) => `${pageId(state)}:${cols}:${caps.cellW || ''}`;

  // The page scaled to full viewport width, reused across vertical scrolling.
  const scaledPage = (state, cols) =>
    memo(scaledCache, scaleId(state, cols), 3,
      () => decodePage(state, raw => scalePage(raw, { cols, cellW: caps.cellW })));

  // The page encoded to a sliceable sixel ONCE (palette + 6px bands), so every
  // scroll step is a band-window slice instead of a fresh chafa+sharp encode.
  const sixelPageCached = (state, cols) =>
    memo(sixelCache, scaleId(state, cols), 3,
      async () => encodeSixelPage((await scaledPage(state, cols)).buffer));

  // Motion-quality: during an animated glide, draw low-color (16) frames so each
  // costs ~290KB not ~1.9MB through the terminal pixel pipeline - the difference
  // between ~7fps and ~40fps on a slow terminal. The landing frame snaps back to
  // full color (the page is already in sixelCache) for a crisp image at rest.
  // Opt-out in the house style (KOMADO_NO_MOTION_QUALITY=1), and only the sixel
  // fit-width path benefits - kitty/'fit' re-encode per frame already, and a
  // strip-capable terminal's glide frames are already cheap (delta strips).
  const motionQuality = format === 'sixel'
    && process.env.KOMADO_NO_MOTION_QUALITY !== '1';
  const sixelGlideCached = (state, cols) =>
    memo(glideCache, scaleId(state, cols), 3,
      async () => encodeSixelPage((await scaledPage(state, cols)).buffer, { colors: '16' }));
  // `gliding` is set by animate() while a pan is in flight; draw() reads it to
  // pick the tier. The landing frame (scroll === scrollTarget) always uses full
  // color regardless, so the crisp image lands the instant motion stops.
  let gliding = false;

  // The next chapter's page list, requested once while the reader sits on a
  // last page (every settled pan ends in prefetchNext). It only warms page 0:
  // draw() still asks the source on the real chapter change, and the page caches
  // key by chapter id + page index, so the warmed bytes and encodes are hits even
  // if the source hands out fresh URLs by then.
  const nextChapterPages = new Map(); // chapterId -> Promise<Page[]>

  function warmPage(state, cols) {
    if (fitWidth && format === 'sixel') {
      sixelPageCached(state, cols).catch(() => {});
      if (motionQuality) sixelGlideCached(state, cols).catch(() => {}); // warm glide tier too
    } else {
      pageBuffer(state).catch(() => {});
    }
  }

  // Warm the caches for the page the user is most likely to hit next. Runs
  // only AFTER a draw burst settles (never on the scroll hot path); the heavy
  // work happens in subprocesses/thread pools (chafa/sharp) or on the network,
  // so the input loop stays responsive. Failures are ignored - the page just
  // loads on demand as before.
  function prefetchNext() {
    if (!pages || panel || closed || tooSmall(size())) return;
    const { cols } = size();
    if (pi + 1 < pages.length) {
      warmPage({ ci, pi: pi + 1, chapter: chapters[ci], pages, page: pages[pi + 1] }, cols);
      return;
    }
    // On a last page the next page is the next chapter's first. Its descriptor
    // comes from that chapter's own page list - never from `pages`.
    const nextCi = ci + 1;
    const chapter = chapters[nextCi];
    if (!chapter) return;
    memo(nextChapterPages, chapter.id, 2, () => source.getPages(chapter.id, { signal }))
      .then((nextPages) => {
        if (closed || !nextPages.length) return;
        warmPage({ ci: nextCi, pi: 0, chapter, pages: nextPages, page: nextPages[0] }, cols);
      })
      .catch(() => {});
  }

  // Fully styled (SGR inside, trailing reset) - callers just position and write.
  function statusBar(state) {
    const snapshot = monitor?.getSnapshot();
    return renderStatusBar({
      cols: state.cols,
      title: manga.title,
      info: chapterLabel(state.chapter),
      page: `${state.pi + 1}/${state.pages.length}`,
      badge: snapshot?.badge,
      tone: snapshot?.tone,
      hints: [
        { keys: `${label('prevPage')}/${label('nextPage')}`, label: 'page' },
        { keys: `${label('scrollDown')}/${label('scrollUp')}`, label: 'pan' },
        { keys: `${label('nextChapter')}/${label('prevChapter')}`, label: 'chapter' },
        { keys: label('fit'), label: 'fit', active: !state.fitWidth },
        { keys: label('back'), label: 'back' },
        ...(monitor ? [{ keys: label('alerts'), label: 'alerts', essential: true }] : []),
        { keys: label('help'), label: 'help', essential: true },
      ],
    });
  }

  function currentPanel() {
    const { cols, rows } = size();
    return readerPanel(panel, 'pixel', cfg, monitor?.getSnapshot(), cols, rows, offset);
  }

  function paintPanel() {
    const { rows } = size();
    const { title, lines, footer } = currentPanel();
    const content = lines.map((line, i) => `${ESC}[${i + 2};1H${line}`).join('');
    stdout.write(`${SYNC_BEGIN}${ESC}[2J${ESC}[H${ESC}[1;38;5;209m${title}${ESC}[0m`
      + `${content}${ESC}[${rows};1H${ESC}[2m${footer}${ESC}[0m${SYNC_END}`);
  }

  // A monitor event must never start a page draw or advance reading progress.
  // If a frame is in flight, its final flush will drain this pending update.
  function refreshStatus() {
    if (closed || !statusDirty || tooSmall(size())) return;
    if (panel) {
      statusDirty = false;
      if (panel === 'alerts') paintPanel();
    } else if (!drawing && painted) {
      statusDirty = false;
      const state = captureDrawState();
      stdout.write(`${SYNC_BEGIN}${ESC}[${state.rows};1H${statusBar(state)}${SYNC_END}`);
    }
  }

  function captureDrawState() {
    const dimensions = size();
    return Object.freeze({
      seq: inputSeq,
      ci,
      pi,
      chapter: chapters[ci],
      pages,
      page: pages?.[pi],
      cols: dimensions.cols,
      rows: dimensions.rows,
      fitWidth,
      scroll,
      scrollTarget,
      restoring,
      anchor,
    });
  }

  // A draw owns exactly one immutable state snapshot. Any input, chapter/page
  // replacement, or geometry change while an image fetch/encode is pending
  // revokes that ownership. Stale continuations must not paint, stamp the delta
  // baseline, persist progress, or turn an encoder error into the current page's
  // error screen.
  function isDrawStale(state) {
    const dimensions = size();
    return closed
      || panel !== null
      || state.seq !== inputSeq
      || state.ci !== ci
      || state.pi !== pi
      || state.chapter !== chapters[ci]
      || state.pages !== pages
      || (state.pages && state.page !== state.pages[state.pi])
      || state.cols !== dimensions.cols
      || state.rows !== dimensions.rows
      || state.fitWidth !== fitWidth
      || state.scroll !== scroll
      || state.scrollTarget !== scrollTarget;
  }

  async function draw({ fullClear = false } = {}) {
    let state = captureDrawState();
    try {
      if (tooSmall(state)) {
        stdout.write(`${ESC}[2J${ESC}[H${truncateWidth('Resize to 20x6', state.cols)}`);
        return true;
      }
      if (panel) return false;
      if (!state.pages) {
        const loadedPages = await source.getPages(state.chapter.id, { signal });
        if (isDrawStale(state)) return;

        // Publish loaded pages only while this chapter snapshot still owns the
        // state. The old implementation assigned after await unconditionally,
        // allowing an old chapter's page list to land in a newer chapter.
        pages = loadedPages;
        pi = resolvePageIndex(state.pi, loadedPages.length);
        state = Object.freeze({ ...state, pi, pages, page: pages[pi] });
      }
      if (!state.pages.length) throw new Error('This chapter has no pages.');
      if (isDrawStale(state)) return;

      const { cols, rows } = state;
      const imgRows = rows - 1; // reserve the bottom row for the status bar
      const status = statusBar(state);

      // Build the bytes for this frame (null ⇒ nothing changed, skip the write).
      // All display bookkeeping stays local until the complete frame has been
      // produced and the snapshot passes its final freshness check.
      let frame = null;
      let frameKind = null;
      let imageRows = imgRows;
      let mScroll = 0;
      let sScroll = state.scroll;
      let nextAnchor = null;
      let nextShownTop = shownTop;
      let nextShownSig = shownSig;

      if (state.fitWidth && format === 'sixel') {
        // The requested tier can fall back from glide to full. Signatures and
        // instrumentation must describe the page actually used, because the
        // two encodes have different palettes and cannot share a delta baseline.
        let tier = motionQuality && gliding && state.scroll !== state.scrollTarget ? 'g' : 'f';
        let page;
        if (tier === 'g') {
          try {
            page = await sixelGlideCached(state, cols);
          } catch {
            if (isDrawStale(state)) return;
            tier = 'f';
            page = await sixelPageCached(state, cols);
          }
        } else {
          page = await sixelPageCached(state, cols);
        }
        if (isDrawStale(state)) return;

        const availablePixels = imgRows * cellH;
        const availableBands = Math.max(1, Math.floor(availablePixels / 6));
        const alignedBands = Math.floor(availableBands / slotBands) * slotBands;
        // Delta scrolling must use the same pixel height as its whole-cell
        // region. Leave unused rows blank; fall back when no whole slot fits.
        // When the artwork already fits there is no need for a scroll region.
        // The final sixel band may occupy fewer than six pixels.
        const fits = page.height <= availablePixels;
        const canStrip = !fits && stripScroll && alignedBands >= slotBands;
        const viewBands = fits ? page.bands.length : canStrip ? alignedBands : availableBands;
        const regionRows = Math.round((viewBands * 6) / cellH);
        const maxStart = Math.max(0, page.bands.length - viewBands);
        let topBand = state.restoring
          ? anchoredTop(state.anchor, page.bands.length, maxStart)
          : Math.round((state.scroll * cellH) / 6);
        if (canStrip && smoothPan && !state.restoring && topBand < maxStart) {
          // Glide on the slot grid so consecutive frames strip-scroll; within
          // a slot of the target, land on the exact band (one full repaint).
          // Never round the bottom back to the previous whole slot. A short
          // final step needs a full repaint so Space cannot skip the tail.
          const targetBand = Math.round((state.scrollTarget * cellH) / 6);
          // Discrete steps already move by slots relative to the current
          // position. Snapping them to an absolute grid skips art after resize.
          if (Math.abs(targetBand - topBand) >= slotBands) {
            topBand = Math.round(topBand / slotBands) * slotBands;
          }
        }
        topBand = Math.max(0, Math.min(topBand, maxStart));
        nextAnchor = scrollAnchor(topBand, page.bands.length, maxStart);

        imageRows = Math.ceil((Math.min(viewBands, page.bands.length) * 6) / cellH);
        mScroll = (maxStart * 6) / cellH;
        sScroll = (topBand * 6) / cellH;

        const geomSig = `${tier}:${state.chapter.id}:${state.pi}:${cols}:${imgRows}`;
        const reuse = !fullClear && shownTop !== null && shownSig === geomSig;
        const delta = reuse ? topBand - shownTop : 0;

        if (reuse && delta === 0) {
          frame = null; // identical frame already on screen
        } else if (canStrip && reuse && delta !== 0
            && Math.abs(delta) % slotBands === 0 && Math.abs(delta) < viewBands) {
          frame = buildDeltaFrame(page, {
            from: shownTop, to: topBand, viewBands, regionRows, rows, status,
          });
          frameKind = 'strip';
        } else {
          const win = sliceSixelPage(page, { startBand: topBand, numBands: viewBands });
          imageRows = Math.ceil(win.height / cellH);
          frame = composeFull(win.sixel, { fullClear, imageRows, imgRows, rows, status });
          frameKind = tier === 'g' ? 'glide' : 'full';
        }
        nextShownTop = topBand;
        nextShownSig = geomSig;
      } else {
        nextShownTop = null; // delta baseline doesn't apply to this render path
        let prepared;
        if (state.fitWidth) {
          const page = await scaledPage(state, cols);
          if (isDrawStale(state)) return;
          const maxPx = Math.max(0, page.height - Math.round(imgRows * cellH));
          const topPx = anchoredTop(state.anchor, page.height, maxPx);
          // prepareImage rounds its maximum up to a full cell. Use the same
          // value at the bottom so Space advances even on partial last rows.
          const restored = topPx === maxPx ? Math.ceil(topPx / cellH) : topPx / cellH;
          prepared = await prepareImage(null, {
            mode: 'width', cols, rows: imgRows, scroll: state.restoring ? restored : state.scroll,
            cellW: caps.cellW, cellH: caps.cellH, scaled: page,
          });
          if (isDrawStale(state)) return;
          nextAnchor = scrollAnchor(Math.min(maxPx, prepared.scroll * cellH), page.height, maxPx);
        } else {
          prepared = await decodePage(state, raw => {
            if (isDrawStale(state)) return;
            return prepareImage(raw, {
              mode: 'fit', cols, rows: imgRows, cellW: caps.cellW, cellH: caps.cellH,
            });
          });
        }
        if (isDrawStale(state)) return;

        imageRows = prepared.imageRows;
        mScroll = prepared.maxScroll;
        sScroll = prepared.scroll;
        const sig = `f:${state.chapter.id}:${state.pi}:${sScroll}:${cols}:${imgRows}`;
        if (fullClear || sig !== shownSig) {
          const buf = await encodePixels(prepared.buffer, { format });
          if (isDrawStale(state)) return;
          // 'fit' images are letterboxed (top-left, smaller than the viewport), so
          // clear first or the previous full-width view shows through the margins.
          frame = composeFull(buf, {
            fullClear: fullClear || !state.fitWidth, imageRows, imgRows, rows, status,
          });
          frameKind = 'full';
        }
        nextShownSig = sig;
      }

      // This is the last check before stdout.write. It is deliberately after
      // every cold fetch/scale/encode so an old result can never be paired with
      // the status/progress fields from whatever state happens to be current.
      if (isDrawStale(state)) return;

      if (frame) {
        // Await the flush: terminal backpressure paces the smooth animator.
        const flushT0 = Date.now();
        const buf = Buffer.concat([SYNC_BEGIN, frame, SYNC_END]);
        await new Promise((res) => stdout.write(buf, res));
        if (isDrawStale(state)) {
          // The write began while current but input arrived during its flush.
          // Force the queued draw to repaint instead of delta-reusing a baseline
          // whose final terminal state is now ambiguous.
          shownTop = null;
          shownSig = null;
          return;
        }
        if (frameKind) perfFrame(Date.now() - flushT0, buf.length, frameKind);
        if (statusDirty && status === statusBar(state)) statusDirty = false;
      }

      // Commit display and reader state only after the frame is known to belong
      // to this snapshot. No awaits occur below, so the commit is atomic with
      // respect to raw input and resize events.
      shownTop = nextShownTop;
      shownSig = nextShownSig;
      painted = true;
      maxScroll = mScroll;
      if (state.restoring) {
        scroll = scrollTarget = sScroll;
        restoring = false;
      } else {
        anchor = nextAnchor;
        scroll = Math.max(0, Math.min(smoothPan && state.fitWidth ? state.scroll : sScroll, mScroll));
        scrollTarget = Math.max(0, Math.min(state.scrollTarget, mScroll));
      }

      // Redrawing an idle reader must never overwrite another window's newer
      // position. A return after visiting another page still counts as a turn.
      if (lastSaved?.chapterId === state.chapter.id && lastSaved.page === state.pi) return true;
      setProgress(manga.key, {
        source: sourceId,
        mangaId: manga.id,
        mangaTitle: manga.title,
        chapterId: state.chapter.id,
        chapterNumber: state.chapter.number,
        chapterVolume: state.chapter.volume,
        page: state.pi,
      });
      lastSaved = { chapterId: state.chapter.id, page: state.pi };
      if (state.pi === state.pages.length - 1 && source.syncChapterRead) {
        source.syncChapterRead(manga.id, state.chapter.id);
      }
      return true;
    } catch (err) {
      if (isDrawStale(state)) return; // stale failures belong to an abandoned page
      logger.warn('viewer draw failed', err);
      scrollTarget = scroll; // halt any in-flight pan animation on the error screen
      // The screen now shows error text, not the last frame - drop the delta
      // baseline so a later draw of the same geometry repaints instead of
      // being skipped as "identical".
      shownTop = null;
      shownSig = null;
      painted = false;
      mouse.cancel();
      stdout.write(`${ESC}[2J${ESC}[H${ESC}[0m`);
      const hints = hintLine([
        { keys: `${label('nextChapter')}/${label('prevChapter')}`, label: 'chapter' },
        { keys: label('back'), label: 'back' },
      ]);
      stdout.write(`${ESC}[1;38;5;203mError:${ESC}[0m ${sanitizeTerminalText(err.message)}\r\n\r\n${hints}\r\n`);
      return true;
    }
  }

  // Whole-viewport frame: home + overwrite (no full ESC[2J each step - that
  // clear-to-blank is what made scrolling blink), erase only the rows a shorter
  // image leaves below, then the status bar. One atomic write avoids partial
  // frames and extra syscalls. Text parts are UTF-8: the status bar carries the
  // manga title/chapter label (arbitrary Unicode), which latin1 mangled into C1
  // control bytes (0x90 is an 8-bit DCS introducer!) on modern terminals. The
  // sixel window is pure ASCII bytes, so it's unaffected either way.
  function composeFull(sixelBuf, { fullClear, imageRows, imgRows, rows, status }) {
    const prefix = fullClear ? `${ESC}[2J${ESC}[H` : `${ESC}[H`;
    let suffix = imageRows < imgRows ? `${ESC}[${imageRows + 1};1H${ESC}[0J` : '';
    suffix += `${ESC}[${rows};1H${status}`;
    return Buffer.concat([Buffer.from(prefix), sixelBuf, Buffer.from(suffix)]);
  }

  // Strip-scroll frame (opt-in): scroll the image area with the terminal and
  // repaint only the slot of sixel that scrolled into view - far less data than
  // re-sending the whole viewport. Valid only for slot-sized shifts (whole cells
  // AND whole bands), so the moved pixels stay band-aligned and there's no seam.
  // Uses LF/RI inside a DECSTBM region (the most widely supported scroll path).
  function buildDeltaFrame(page, { from, to, viewBands, regionRows, rows, status }) {
    const delta = to - from; // bands, a non-zero multiple of slotBands
    const dc = Math.round((Math.abs(delta) * 6) / cellH); // whole cells scrolled
    const region = `${ESC}[1;${regionRows}r`;
    const reset = `${ESC}[r`;
    const statusLine = `${ESC}[${rows};1H${status}`;
    let head; let strip;
    if (delta > 0) {
      // content up → repaint the freed strip at the bottom
      head = `${region}${ESC}[${regionRows};1H${'\n'.repeat(dc)}${reset}${ESC}[${regionRows - dc + 1};1H`;
      strip = sliceSixelPage(page, { startBand: from + viewBands, numBands: delta }).sixel;
    } else {
      // content down → repaint the freed strip at the top
      head = `${region}${ESC}[1;1H${`${ESC}M`.repeat(dc)}${reset}${ESC}[1;1H`;
      strip = sliceSixelPage(page, { startBand: to, numBands: -delta }).sixel;
    }
    // UTF-8 for the text parts (status bar glyphs) - see composeFull.
    return Buffer.concat([Buffer.from(head), strip, Buffer.from(statusLine)]);
  }

  // Coalescing scheduler: while a draw runs, extra requests collapse into a
  // single follow-up at the latest state - input is never dropped and draws
  // never stack up behind a slow encode. `drawDone` is the run's completion
  // promise; the pan animator awaits it to pace itself to the terminal.
  function schedule({ fullClear = false } = {}) {
    if (closed) return;
    if (fullClear) needsFullClear = true;
    if (drawing) { pending = true; return; }
    drawing = true;
    drawDone = (async () => {
      try {
        do {
          pending = false;
          const fc = needsFullClear;
          const committed = await draw({ fullClear: fc });
          // A resize clear stays sticky until a fresh snapshot really paints it.
          // If this pass went stale during an await, the queued current draw must
          // still erase pixels outside a newly shrunken viewport.
          if (fc && committed) needsFullClear = false;
        } while (pending && !closed);
      } finally {
        drawing = false;
        refreshStatus();
      }
      prefetchNext(); // input burst settled - warm the next page off the hot path
    })();
  }

  // Input moves the TARGET; smooth mode animates toward it, discrete modes
  // jump. Distances are cells, unchanged (2/keypress, ~a viewport for space).
  // `reason` tags the gesture in komado.log under KOMADO_DEBUG (key/wheel/etc).
  let gestureReason = '';
  function pan(deltaCells, reason = '') {
    return panTo(scrollTarget + deltaCells, reason);
  }
  function panTo(cells, reason = '') {
    if (restoring) return false;
    const next = Math.max(0, Math.min(maxScroll, cells));
    if (next === scrollTarget) return false;
    if (reason) gestureReason = reason;
    scrollTarget = next;
    if (!smoothNow()) scroll = scrollTarget;
    return true;
  }

  let animating = false;
  // Eased-pan frame loop. Each tick advances `scroll` along the exponential
  // curve and draws; awaiting drawDone paces the loop to what the terminal
  // actually swallows (slow terminal -> fewer ticks -> larger dt -> bigger
  // steps: motion stays time-correct). Holding a key extends scrollTarget
  // while the loop runs, which is what gives the glide-and-settle feel.
  function animate() {
    if (animating) return;
    animating = true;
    gliding = true;   // draw() reads this to pick the low-color motion-quality tier
    perfBegin();
    (async () => {
      let last = Date.now() - FRAME_MS; // first tick moves a full frame's worth
      let sentBand = shownTop;          // band position last handed to draw()
      try {
        while (!closed && scroll !== scrollTarget) {
          const now = Date.now();
          scroll = easeToward(scroll, scrollTarget, now - last, TAU_MS, SNAP_CELLS);
          last = now;
          const band = Math.round((scroll * cellH) / 6);
          const landed = scroll === scrollTarget;
          // Render only meaningful moves: sub-MIN_STEP ticks keep easing but
          // skip the draw, so frames are fewer and each visibly advances.
          // The landing frame always renders - and at scroll===scrollTarget it
          // selects the full-color tier, snapping crisp the instant motion ends.
          if (landed || sentBand === null || Math.abs(band - sentBand) >= MIN_STEP_BANDS) {
            sentBand = band;
            schedule();
            await drawDone;
          }
          if (closed || scroll === scrollTarget) break;
          const rest = FRAME_MS - (Date.now() - now);
          if (rest > 0) await new Promise((r) => setTimeout(r, rest));
        }
      } finally {
        animating = false;
        gliding = false;
        perfEnd(gestureReason || 'pan');
        gestureReason = '';
      }
    })();
  }

  function resetPage() {
    scroll = scrollTarget = maxScroll = 0;
    anchor = shownTop = shownSig = null;
    painted = restoring = false;
    mouse.cancel();
    needsFullClear = true;
    return true;
  }

  function changeChapter(delta, target = 0) {
    const next = ci + delta;
    if (next < 0 || next >= chapters.length) return false;
    ci = next;
    pi = target;
    pages = null;
    return resetPage();
  }

  function changePage(delta) {
    if (!pages) return false; // never skip a chapter during its page load
    if (pi + delta < 0) return changeChapter(-1, null);
    if (pi + delta >= pages.length) return changeChapter(1);
    pi += delta;
    return resetPage();
  }

  // A resize or panel interrupts momentum at the last committed position.
  // Keep its anchor across intermediate draws, including a temporarily tiny pane.
  function invalidateView() {
    mouse.cancel();
    inputSeq += 1;
    painted = false;
    scrollTarget = scroll;
    restoring = true;
    shownTop = shownSig = null;
    needsFullClear = true;
  }

  function navigate(action, rows) {
    // The scrollable strip region can be shorter than the physical pane.
    // Never step over artwork between consecutive viewport windows.
    const region = stripScroll ? Math.floor((rows - 1) / slotCells) * slotCells : 0;
    const step = Math.min(rows - 2, region || rows - 1);
    const scrollStep = region && !smoothPan ? slotCells : 2;
    switch (action) {
      case 'readThrough':
        return fitWidth && scrollTarget < maxScroll ? pan(step, 'space') : changePage(1);
      case 'nextPage': return changePage(1);
      case 'prevPage': return changePage(-1);
      case 'scrollDown': return pan(scrollStep, 'key-down');
      case 'scrollUp': return pan(-scrollStep, 'key-up');
      case 'wheelDown': return pan(WHEEL_CELLS, 'wheel-down');
      case 'wheelUp': return pan(-WHEEL_CELLS, 'wheel-up');
      case 'pageDown': return pan(step, 'pgdn');
      case 'pageUp': return pan(-step, 'pgup');
      case 'nextChapter': return changeChapter(1);
      case 'prevChapter': return changeChapter(-1);
      case 'top': return panTo(0, 'top');
      case 'bottom': return panTo(maxScroll, 'bottom');
      case 'fit':
        fitWidth = !fitWidth;
        return resetPage();
      default: return false;
    }
  }

  let prevRaw = stdin.isRaw;
  let onKey;
  let keyTokenizer;
  // Ink leaves stdin unref'd after unmount, so a bare `await`-for-keypress won't
  // keep the process alive - it would exit the moment the first page is drawn.
  // A ref'd timer holds the event loop open until we're done.
  const keepAlive = setInterval(() => {}, 1 << 30);
  // Re-render on terminal resize so the page tracks the window size. Full clear:
  // a narrower/shorter window can leave stale pixels outside the new image.
  const onResize = () => {
    invalidateView();
    if (panel && !tooSmall(size())) paintPanel();
    else schedule({ fullClear: true });
  };
  const unsubscribe = monitor?.subscribe(() => {
    statusDirty = true;
    refreshStatus();
  });
  try {
    // Listen before the cold initial render. A resize during its fetch/encode
    // revokes that snapshot and queues a correctly-sized replacement instead
    // of leaving the viewer blank until the first keypress.
    stdout.on('resize', onResize);
    schedule({ fullClear: true });
    // Ink restores cooked mode on a deferred tick. Wait only for that tick
    // so Back and Ctrl+C can interrupt even the very first network request.
    const initialDraw = drawDone;
    await new Promise(resolve => setImmediate(resolve));
    prevRaw = stdin.isRaw;
    await new Promise((resolve, reject) => {
      // Warm the first glide only after the initial page has committed.
      initialDraw.then(() => {
        if (!motionQuality || closed || !painted) return;
        const current = captureDrawState();
        if (current.fitWidth && current.page && !isDrawStale(current)) {
          sixelGlideCached(current, current.cols).catch(() => {});
        }
      }).catch(reject);
      const handleTokens = (tokens) => {
        const { cols, rows } = size();
        let dirty = false;
        for (const token of tokens) {
          if (token === '\x03') { resolve(); return; }
          const mouseAction = mouse.read(token, painted && !panel
            ? { left: 1, right: cols, top: 1, bottom: rows - 1 } : null);
          const action = mouseAction || actionFor('pixel', rawKey(token), cfg);
          if (!action) continue;
          if (panel) {
            if (['back', 'help', 'alerts', 'quit'].includes(action)) {
              const wasAlerts = panel === 'alerts';
              panel = null;
              invalidateView();
              if (wasAlerts) monitor?.acknowledge();
              schedule({ fullClear: true });
            } else if (!tooSmall(size())) {
              offset = panelOffset(action, currentPanel());
              paintPanel();
            }
            return;
          }
          if (action === 'back' || action === 'quit') { resolve(); return; }
          if (tooSmall(size())) continue;
          if (action === 'help' || action === 'alerts') {
            invalidateView();
            panel = action;
            offset = 0;
            paintPanel();
            return;
          }
          dirty = navigate(action, rows) || dirty;
        }
        if (!dirty) return; // nothing recognized - no redraw
        // Update targets synchronously, then draw once: discrete changes
        // coalesce into the fewest draws; an unfinished pan hands off to the
        // animator (which no-ops if it's already running). The smoothNow()
        // gate matters: discrete modes can leave scroll ≠ scrollTarget for a
        // moment (slot-rounded write-back), and animating a sub-slot gap
        // would spin without converging.
        inputSeq += 1;
        if (smoothNow() && scroll !== scrollTarget) animate();
        else schedule();
      };
      // Fast autorepeat can batch sequences, while PTY/SSH boundaries can split
      // CSI, SS3, and mouse reports across data events. The stateful decoder
      // handles both and delays a lone Escape just long enough to disambiguate it.
      keyTokenizer = createKeyTokenizer(handleTokens);
      onKey = (data) => keyTokenizer.push(data.toString('latin1'));

      stdin.removeAllListeners('data');
      try { stdin.setRawMode(true); } catch { /* ignore */ }
      stdin.resume();
      stdin.ref?.();
      stdin.on('data', onKey);
      if (mouse.start) stdout.write(mouse.start);
    });
  } finally {
    closed = true; // the animator must not schedule writes past this point
    viewer.abort();
    unsubscribe?.();
    clearInterval(keepAlive);
    stdout.removeListener('resize', onResize);
    if (onKey) stdin.removeListener('data', onKey);
    keyTokenizer?.close();
    try { stdin.setRawMode(prevRaw); } catch { /* ignore */ }
    stdout.write(`${mouse.stop}${ESC}[2J${ESC}[H${ESC}[0m`);
  }

  return { name: 'manga', params: { sourceId, manga }, view: { chapterId: chapters[ci]?.id } };
}
