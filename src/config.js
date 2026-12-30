import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

// Self-contained runtime home. Override with KOMADO_HOME (handy for tests).
const usingDefaultHome = !process.env.KOMADO_HOME;
const HOME = usingDefaultHome
  ? path.join(os.homedir(), '.komado')
  : path.resolve(process.env.KOMADO_HOME);
// The pre-rename home (the project used to be "manga-tui") - migrated once on
// first run so existing config / reading progress / MangaDex login carry over.
const LEGACY_HOME = path.join(os.homedir(), '.manga-tui');

export const paths = {
  home: HOME,
  configFile: path.join(HOME, 'config.json'),
  progressFile: path.join(HOME, 'progress.json'),
  credentialsFile: path.join(HOME, 'credentials.json'),
  cacheDir: path.join(HOME, 'cache'),
  pageCacheDir: path.join(HOME, 'cache', 'pages'), // kept apart from the renderer's temp files
  logFile: path.join(HOME, 'komado.log'),
};

export function ensureDirs() {
  // One-time migration from the old ~/.manga-tui home so saved state isn't
  // orphaned. Best-effort, default-home only (same filesystem → rename suffices).
  if (usingDefaultHome && !fs.existsSync(HOME) && fs.existsSync(LEGACY_HOME)) {
    try { fs.renameSync(LEGACY_HOME, HOME); } catch { /* leave the legacy dir as-is */ }
  }
  fs.mkdirSync(paths.home, { recursive: true });
  // History, login and preferences only require the home itself. A broken
  // image cache must not prevent an otherwise safe save or block doctor.
  return ensureCacheDir();
}

export function cacheDirectoryAvailable() {
  try { return fs.lstatSync(paths.cacheDir).isDirectory(); }
  catch { return false; }
}

export function ensureCacheDir() {
  try {
    fs.mkdirSync(paths.cacheDir, { recursive: true });
    if (!cacheDirectoryAvailable()) return false;
    fs.accessSync(paths.cacheDir, fs.constants.W_OK | fs.constants.X_OK);
    return true;
  } catch { return false; }
}

export const DEFAULT_CONFIG = {
  localLibraryPaths: [],   // directories scanned by the local source
  language: 'en',          // preferred MangaDex translatedLanguage
  contentRating: ['safe', 'suggestive'],
  dataSaver: true,         // smaller MangaDex page images - ideal for a terminal
  renderer: 'auto',        // auto | halfblock | chafa
  theme: 'default',
  clickToAdvance: true,
  wheelScroll: true,
  smoothScroll: true,
  defaultFit: false,
  shortcuts: {},
  companionWidth: 60,
  companionShortcut: 'ctrl+alt+k',
  companionTerminal: 'auto',
  companionAgents: null,
  agentBadge: true,
  desktopNotifications: true,
  notifyInput: true,
  notifyDone: true,
  syncProgress: true,      // push read-markers to MangaDex while logged in
  pageCacheMB: 512,        // on-disk cache of downloaded MangaDex pages; 0 = off
};

export const MANGADEX = {
  api: 'https://api.mangadex.org',
  auth: 'https://auth.mangadex.org/realms/mangadex/protocol/openid-connect/token',
  uploads: 'https://uploads.mangadex.org',
  userAgent: 'komado/0.2 (+https://github.com/RyuPrad/komado)',
  pageLimit: 20,
};
