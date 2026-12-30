#!/usr/bin/env node
import process from 'node:process';
import { readFileSync } from 'node:fs';
import { sanitizeTerminalText } from './lib/text.js';

const version = () => JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const safeFailure = err => err instanceof SyntaxError ? 'Invalid data. Check the JSON format.' : err?.message || 'Komado failed.';
const logFailure = err => err instanceof SyntaxError ? safeFailure(err) : err?.stack || err;

function printHelp() {
  console.log(`komado - a terminal manga reader (MangaDex + local files)

Usage:
  komado                 launch the interactive reader
  komado companion       read with agent alerts in this pane
  komado companion setup configure a split shortcut and agent hooks
  komado companion doctor   check Companion integrations
  komado companion remove   remove Companion integrations
  komado shortcuts reset    restore in-app keyboard shortcuts
  komado doctor          print terminal/image capabilities and config
  komado render <img>    render one image (path or URL) at best fidelity
  komado --version       print version
  komado --help          show this help

Defaults: ? for help, Enter to select, Esc to go back. Click anywhere in the
reading area for the next page. The wheel scrolls. Configure in Settings.

On a sixel/kitty terminal, opening a chapter launches a full-resolution pixel
viewer:  ←/→ or a/d page · ↑/↓ or mouse wheel pan (smooth) · N/P chapter ·
         f fit-width/whole-page · q back

Otherwise the in-terminal cell reader is used:
  ↑/↓ or j/k   scroll        ←/→ or h/l   prev/next page
  space        page down     N / P        next/prev chapter
  f            fit-to-screen r            cycle renderer
  g / G        top / bottom  esc          back        q   quit
`);
}

// A sharp that can't load (e.g. a Windows install run from WSL) would otherwise
// die with a raw stack trace on the first image. Returns null when it loads.
async function sharpLoadProblem() {
  try {
    await import('sharp');
    return null;
  } catch (err) {
    const { fileURLToPath } = await import('node:url');
    const { explainSharpFailure } = await import('./lib/sharpCheck.js');
    return explainSharpFailure(err, { file: fileURLToPath(import.meta.url) });
  }
}

async function requireSharp() {
  const problem = await sharpLoadProblem();
  if (!problem) return;
  console.error(`komado: ${problem}`);
  process.exit(1);
}

async function doctor() {
  const { detectCapabilities, probeTerminal, pickInlineBackend } = await import('./render/detect.js');
  const { paths, ensureDirs } = await import('./config.js');
  const { getConfig } = await import('./state/store.js');
  const { sanitizeTerminalText: clean } = await import('./lib/text.js');
  const cacheReady = ensureDirs();
  const caps = { ...detectCapabilities() };
  if (!cacheReady) caps.chafa = false;
  const cfg = getConfig();
  const probe = await probeTerminal();

  console.log('komado doctor\n');
  console.log('Terminal:');
  console.log(`  TERM=${clean(caps.term)}  TERM_PROGRAM=${clean(caps.termProgram || '(none)')}`);
  console.log(`  truecolor:        ${caps.truecolor}`);
  if (probe.queried) {
    console.log(`  kitty graphics:   ${probe.kitty}  (probed)`);
    console.log(`  sixel:            ${probe.sixel}  (probed)`);
    if (probe.tmuxBlocked) console.log('  tmux client lacks sixel support. Using the cell reader.');
    if (probe.cellW || probe.cellH) {
      console.log(`  cell size:        ${probe.cellW ?? '?'}x${probe.cellH ?? '?'} px`);
    }
  } else {
    console.log(`  kitty graphics:   ${caps.kitty}  (env guess - run in a real terminal to probe)`);
    console.log(`  sixel:            ${caps.sixel}  (env guess - run in a real terminal to probe)`);
  }
  const sharpProblem = await sharpLoadProblem();
  const sharpVersions = sharpProblem ? null : (await import('sharp')).default.versions;
  console.log(`  image library:    ${sharpProblem ? 'FAILED to load (see below)' : `sharp ${sharpVersions.sharp} (libvips ${sharpVersions.vips})`}`);
  const chafa = cacheReady ? (caps.chafa ? caps.chafaVersion : 'not installed') : 'disabled (cache folder unavailable)';
  console.log(`  chafa:            ${chafa}`);
  console.log(`  inline backend:   ${pickInlineBackend(cfg, caps)}  (config.renderer=${clean(cfg.renderer)})`);
  if (cacheReady && probe.queried) {
    const protos = [probe.kitty && 'kitty', probe.sixel && 'sixel'].filter(Boolean);
    console.log(
      protos.length
        ? `\n  → Pixel graphics available (${protos.join(', ')}). Crisp rendering is possible:\n    test it with  node dist/cli.js render <some-image>`
        : '\n  → No pixel protocol detected - rendering is limited to character cells.',
    );
  }
  if (sharpProblem) console.log(`\n  → ${sharpProblem.split('\n').join('\n    ')}`);
  console.log('\nPaths:');
  console.log(`  home:     ${clean(paths.home)}`);
  console.log(`  config:   ${clean(paths.configFile)}`);
  console.log(`  progress: ${clean(paths.progressFile)}`);
  console.log(`  cache:    ${clean(paths.cacheDir)}`);
  console.log('\nConfig:');
  console.log(`  language:          ${clean(cfg.language)}`);
  console.log(`  dataSaver:         ${cfg.dataSaver}`);
  console.log(`  renderer:          ${clean(cfg.renderer)}`);
  console.log(`  contentRating:     ${clean(cfg.contentRating.join(', '))}`);
  console.log(`  localLibraryPaths: ${clean(cfg.localLibraryPaths.length ? cfg.localLibraryPaths.join(', ') : '(none - add in Settings)')}`);
  const { pageCacheStats } = await import('./state/pageCache.js');
  const cache = await pageCacheStats().catch(() => null);
  const size = cache?.bytes > 0 && cache.bytes < 0.05 * 1024 * 1024 ? '<0.1' : ((cache?.bytes || 0) / (1024 * 1024)).toFixed(1);
  const used = cache ? `${cache.files} ${cache.files === 1 ? 'page' : 'pages'}, ${size} MB` : 'usage unavailable, check permissions';
  console.log(`  pageCacheMB:       ${cfg.pageCacheMB > 0 ? cfg.pageCacheMB : '0 (off)'}  (${used} in ${clean(paths.pageCacheDir)})`);
}

async function renderCmd(target, rest) {
  if (!target) {
    console.error('usage: komado render <image-path-or-url> [width]');
    process.exit(1);
  }
  await requireSharp();
  const width = Number(rest[0]) || process.stdout.columns || 80;

  let buf;
  if (/^https?:/.test(target)) {
    const { fetchWithBackoff } = await import('./lib/fetchWithBackoff.js');
    const res = await fetchWithBackoff(target);
    if (!res.ok) {
      try { await res.body?.cancel(); } catch { /* already closed */ }
      throw Error('Could not load image (HTTP ' + res.status + ').');
    }
    buf = Buffer.from(await res.arrayBuffer());
  } else {
    const { readRegularFile } = await import('./sources/local/file.js');
    buf = await readRegularFile(target);
  }

  const { detectCapabilities } = await import('./render/detect.js');
  const caps = detectCapabilities();

  if (caps.chafa && process.stdout.isTTY) {
    // Let chafa probe the real terminal and pick kitty > sixel > symbols.
    const os = await import('node:os');
    const path = await import('node:path');
    const { writeFile, unlink } = await import('node:fs/promises');
    const sharp = (await import('sharp')).default;
    const { imageSize } = await import('./render/image.js');
    const { spawnChafaToTerminal } = await import('./render/chafa.js');

    const { width: iw, height: ih } = await imageSize(buf);
    const rows = Math.max(1, Math.round(((ih / iw) * width) / 2));
    const tmp = path.join(os.tmpdir(), `komado-render-${Date.now()}.png`);
    await writeFile(tmp, await sharp(buf).rotate().png().toBuffer());
    spawnChafaToTerminal(tmp, { cols: width, rows });
    await unlink(tmp).catch(() => {});
  } else {
    const { renderHalfBlock } = await import('./render/halfblock.js');
    const out = await renderHalfBlock(buf, { cols: width });
    process.stdout.write(out.lines.join('\n') + '\n');
  }
}

async function runApp(companion = false) {
  const appVersion = version();
  const { ensureDirs, paths } = await import('./config.js');
  const { appendFileSync, existsSync } = await import('node:fs');
  const cacheReady = ensureDirs();
  const { getConfig, flushProgress, getHistoryProblem } = await import('./state/store.js');
  const firstRun = !existsSync(paths.progressFile) &&
    (!existsSync(paths.configFile) || getConfig().guideSeen === false);

  if (!process.stdout.isTTY) {
    console.error('komado needs an interactive terminal (TTY). Run it directly in your terminal.');
    process.exit(1);
  }
  await requireSharp(); // before the probe + alt screen, so the message stays readable

  // Always record crashes (not gated on KOMADO_DEBUG) so failures aren't lost
  // when the alt-screen is torn down.
  const logCrash = (label, err) => {
    try {
      appendFileSync(paths.logFile, `[${new Date().toISOString()}] ${label}: ${logFailure(err)}\n`);
    } catch { /* ignore */ }
  };

  // Probe the terminal for pixel-protocol support before Ink grabs stdin.
  // KOMADO_FORCE_PIXEL skips the probe (useful if detection is wrong, or for
  // exercising the viewer in a dumb terminal).
  const { detectCapabilities, probeTerminal } = await import('./render/detect.js');
  const probed = process.env.KOMADO_FORCE_PIXEL
    ? { queried: true, sixel: true, kitty: false }
    : await probeTerminal();
  const caps = { ...detectCapabilities(), ...probed };
  if (!cacheReady) caps.chafa = false; // keep the half-block reader usable

  const { render } = await import('ink');
  const { App } = await import('./app.js');
  const { runViewer } = await import('./sixel-reader.js'); // pre-import (no mid-loop gap)
  const { beginRequestSession, endRequestSession } = await import('./lib/fetchWithBackoff.js');
  const monitor = companion ? (await import('./companion/monitor.js')).createMonitor() : null;
  const requestSession = beginRequestSession();

  // Alternate screen + hidden cursor for a clean, scrollback-free experience.
  const restore = () => process.stdout.write('\x1b[?2004l\x1b[?1006l\x1b[?1002l\x1b[?1000l\x1b[?25h\x1b[?1049l');
  process.stdout.write('\x1b[?1049h\x1b[?25l');
  process.on('exit', restore);

  try {
    // Browse in Ink; when a chapter is opened on a pixel-capable terminal the
    // app requests the sixel viewer: unmount Ink → run viewer → remount Ink.
    let resumeStack = null;
    for (;;) {
      let viewerRequest = null;
      let instance;
      const onViewer = (payload, stack) => {
        resumeStack = stack;
        viewerRequest = payload;
        // Defer so we don't unmount Ink in the middle of its input dispatch.
        setImmediate(() => {
          try { instance.unmount(); } catch (err) { logCrash('unmount failed', err); }
        });
      };
      instance = render(<App version={appVersion} caps={caps} onViewer={onViewer} initialStack={resumeStack}
        firstRun={firstRun && !resumeStack} monitor={monitor} />, {
        exitOnCtrlC: true,
      });

      try {
        await instance.waitUntilExit();
      } catch (err) {
        logCrash('ink exited with error', err); // don't let an Ink reject kill us
      }

      if (!viewerRequest) break; // normal quit

      process.stdin.resume(); // keep the event loop alive across the handoff
      let resumeRoute;
      try {
        resumeRoute = await runViewer({ ...viewerRequest, caps, monitor });
      } catch (err) {
        logCrash('viewer crashed', err);
        resumeRoute = { name: 'manga', params: { sourceId: viewerRequest.sourceId, manga: viewerRequest.manga } };
      }
      // Keep the full route back to the catalog across the raw viewer.
      // Continue opens the viewer directly, so it needs a new manga route.
      const previous = resumeStack.at(-1);
      if (previous.name !== 'manga') resumeStack = [...resumeStack, resumeRoute];
      else if (resumeRoute.view) resumeStack = [...resumeStack.slice(0, -1), { ...previous, view: resumeRoute.view }];
    }
  } finally {
    monitor?.close();
    endRequestSession(requestSession);
    if (!flushProgress()) process.exitCode = 1;
    restore();
    if (getHistoryProblem()) console.error(getHistoryProblem());
    process.removeListener('exit', restore);
  }
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case '--help':
    case '-h':
      return printHelp();
    case '--version':
    case '-v':
      return console.log(version());
    case 'doctor':
      return doctor();
    case 'shortcuts': {
      if (rest.length !== 1 || rest[0] !== 'reset') {
        process.exitCode = 1;
        return console.error('Usage: komado shortcuts reset');
      }
      const { setConfig } = await import('./state/store.js');
      setConfig({ shortcuts: {} });
      return console.log('In-app shortcuts restored. To change the launch shortcut, run komado companion setup.');
    }
    case 'companion': {
      if (!rest.length) return runApp(true);
      if (rest[0] === 'hook') {
        // An observer must never block the agent or log the hook payload.
        try {
          const { runHook } = await import('./companion/monitor.js');
          await runHook(rest[1]);
        } catch { /* best effort */ }
        return;
      }
      if (rest[0] === '--help' || rest[0] === '-h') return printHelp();
      try {
        const { runSetupCommand } = await import('./companion/setup.js');
        return await runSetupCommand(rest);
      } catch (err) {
        console.error(sanitizeTerminalText(safeFailure(err)));
        process.exitCode = 1;
        return;
      }
    }
    case 'render':
      return renderCmd(rest[0], rest.slice(1));
    default:
      return runApp();
  }
}

main().catch(async (err) => {
  process.stdout.write('\x1b[?2004l\x1b[?25h\x1b[?1049l');
  try {
    const { appendFileSync } = await import('node:fs');
    const { paths } = await import('./config.js');
    appendFileSync(paths.logFile, `[${new Date().toISOString()}] FATAL: ${logFailure(err)}\n`);
  } catch { /* ignore */ }
  console.error(sanitizeTerminalText(safeFailure(err)));
  process.exit(1);
});
