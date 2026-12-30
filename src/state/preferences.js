import { DEFAULT_CONFIG } from '../config.js';
import { RENDERER_CYCLE } from '../render/detect.js';

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.trim() !== '' && !value.includes('\0');

// Build a usable view without rewriting the file. In particular, unavailable
// library roots and setup ownership records must survive unrelated edits.
export function normalizeConfig(raw) {
  const cfg = { ...DEFAULT_CONFIG, ...(record(raw) ? raw : {}) };
  for (const [key, fallback] of Object.entries(DEFAULT_CONFIG)) {
    if (typeof fallback === 'string' && !text(cfg[key])) cfg[key] = fallback;
    if (typeof fallback === 'boolean' && typeof cfg[key] !== 'boolean') {
      // A malformed permission should never opt the user into sync or alerts.
      cfg[key] = ['syncProgress', 'desktopNotifications', 'notifyDone', 'notifyInput', 'agentBadge'].includes(key)
        ? false : fallback;
    }
  }
  cfg.localLibraryPaths = Array.isArray(cfg.localLibraryPaths) ? cfg.localLibraryPaths.filter(text) : [];
  cfg.contentRating = Array.isArray(cfg.contentRating)
    ? cfg.contentRating.filter(text) : [...DEFAULT_CONFIG.contentRating];
  if (!RENDERER_CYCLE.includes(cfg.renderer)) cfg.renderer = DEFAULT_CONFIG.renderer;
  if (!record(cfg.shortcuts)) cfg.shortcuts = {};
  if (!Number.isFinite(cfg.pageCacheMB) || cfg.pageCacheMB < 0) cfg.pageCacheMB = 0;
  if (!Number.isInteger(cfg.companionWidth) || cfg.companionWidth < 20 || cfg.companionWidth > 80) {
    cfg.companionWidth = DEFAULT_CONFIG.companionWidth;
  }
  // null enables automatic detection. An invalid explicit selection must
  // not silently enable every installed agent.
  if (cfg.companionAgents !== null) {
    cfg.companionAgents = Array.isArray(cfg.companionAgents) ? cfg.companionAgents.filter(text) : [];
  }
  return cfg;
}

export function normalizeCredentials(raw) {
  if (!record(raw)) return null;
  const { clientId, clientSecret, refreshToken } = raw;
  if (![clientId, clientSecret, refreshToken].every(text)) return null;
  // Only these fields may flow back to disk on token rotation.
  return { clientId, clientSecret, refreshToken };
}
