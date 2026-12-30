import { fetchWithBackoff } from '../../lib/fetchWithBackoff.js';
import { MANGADEX } from '../../config.js';
import { AuthError } from '../../lib/AppError.js';
import { getCredentials, setCredentials, clearCredentials, beginCredentialRefresh } from '../../state/store.js';
import { logger } from '../../lib/logger.js';
import { awaitWithSignal, throwIfAborted } from '../../lib/abort.js';

// MangaDex auth is OAuth2 "personal clients" (Keycloak). The user registers a
// client at mangadex.org/settings, then we exchange client id/secret + their
// username/password for a short-lived (15-min) access token and a rotating
// refresh token. Reading manga needs none of this - login only unlocks the
// user's follows/library and read-marker sync.

// The access token lives in memory only; the refresh token is the durable
// secret (persisted by the credential store).
let access = { token: null, expiresAt: 0 };
let refreshing = null; // shared in-flight refresh promise (stampede guard)
let sessionGeneration = 0;
let loginAttempt = 0;

let observed;

function changeSession(next) {
  observed = next;
  sessionGeneration += 1;
  loginAttempt += 1;
  access = { token: null, expiresAt: 0 };
  refreshing = null;
}

// Credentials may change while a different pane is handling a request.
// Treat external rotations as a session change too. We cannot infer the
// account from a client id, and no access token is shared between processes.
function currentCredentials() {
  const saved = getCredentials();
  if (observed === undefined) observed = saved;
  else if (observed !== saved) changeSession(saved);
  return saved;
}

export function getSessionGeneration() {
  currentCredentials();
  return sessionGeneration;
}

const FORM = { 'Content-Type': 'application/x-www-form-urlencoded' };
const SKEW_MS = 30_000; // refresh this far ahead of the real expiry

export function isLoggedIn() {
  return !!currentCredentials();
}

function postToken(params, signal) {
  return fetchWithBackoff(MANGADEX.auth, {
    method: 'POST',
    headers: FORM,
    body: new URLSearchParams(params).toString(),
    signal,
    retries: 1,
  });
}

async function tokenRequest(params, { signal } = {}) {
  // Ask for an OFFLINE refresh token so the session survives app restarts and
  // long idle gaps (it's refreshed on each use, ~30-day idle window) instead of
  // dying with the short-lived SSO session. If the client isn't allowed that
  // scope, transparently fall back to a normal token so login still works.
  let res = await postToken({ ...params, scope: 'offline_access' }, signal);
  const readTokenBody = async response => {
    try { return await response.json(); }
    catch (err) {
      throwIfAborted(signal);
      if (err instanceof SyntaxError) throw new AuthError('Invalid sign-in response from MangaDex. Please try again.');
      throw err;
    }
  };
  let json = await readTokenBody(res);
  throwIfAborted(signal);
  if (res.status === 400 && json?.error === 'invalid_scope') {
    res = await postToken(params, signal);
    json = await readTokenBody(res);
    throwIfAborted(signal);
  }
  if (!res.ok) {
    const detail = typeof json?.error_description === 'string' ? json.error_description : typeof json?.error === 'string' ? json.error : `HTTP ${res.status}`;
    throw new AuthError(authMessage(res.status, detail), {
      meta: { statusCode: res.status, oauthError: json?.error === 'invalid_grant' ? 'invalid_grant' : undefined },
    });
  }
  const valid = value => typeof value === 'string' && /^[A-Za-z0-9._~+/-]+=*$/.test(value);
  if (!valid(json?.access_token)
      || ((params.grant_type === 'password' || json.refresh_token != null) && !valid(json.refresh_token))) {
    throw new AuthError('Invalid sign-in response from MangaDex. Please try again.');
  }
  return json;
}

function applyTokens(creds, json, expected) {
  // Commit credentials first. A failed write must not switch accounts
  // in memory or leave a new access token paired with the old session.
  const saved = setCredentials({ ...creds, refreshToken: json.refresh_token || creds.refreshToken }, expected);
  if (!saved) {
    currentCredentials();
    return false;
  }
  observed = saved;
  const seconds = typeof json.expires_in === 'number' ? json.expires_in : 900;
  access = { token: json.access_token, expiresAt: Date.now() + seconds * 1000 };
  return true;
}

export async function login({ clientId, clientSecret, username, password }, { signal } = {}) {
  throwIfAborted(signal);
  currentCredentials();
  const attempt = ++loginAttempt;
  const generation = sessionGeneration;
  const json = await tokenRequest({
    grant_type: 'password',
    username,
    password,
    client_id: clientId,
    client_secret: clientSecret,
  }, { signal });
  throwIfAborted(signal);
  if (attempt !== loginAttempt || generation !== getSessionGeneration()) {
    throw new DOMException('Login superseded', 'AbortError');
  }
  if (!applyTokens({ clientId, clientSecret, refreshToken: json.refresh_token }, json, observed)) {
    throw new AuthError('MangaDex account changed. Please try again.');
  }
  sessionGeneration += 1;
  refreshing = null;
  return true;
}

export function logout(expected = observed === undefined ? getCredentials() : observed) {
  let cleared;
  try { cleared = clearCredentials(expected); }
  catch { throw new AuthError('Could not log out. Check credentials.json permissions and retry.'); }
  if (cleared === false) {
    currentCredentials();
    throw new AuthError('MangaDex account changed. Please try again.');
  }
  changeSession(null);
}

// Returns a currently-valid access token, refreshing if needed, or null when
// not logged in. `force` ignores the cached token (used after a 401).
export async function getAccessToken({ signal, force = false } = {}) {
  throwIfAborted(signal);
  const creds = currentCredentials();
  if (!creds) return null;
  if (!force && access.token && Date.now() < access.expiresAt - SKEW_MS) {
    return access.token;
  }
  if (!refreshing) {
    const generation = sessionGeneration;
    const pending = Promise.resolve().then(async () => {
      let release;
      try {
        release = beginCredentialRefresh();
        if (!release) throw new AuthError('MangaDex is refreshing in another window. Please try again.');
        if (generation !== getSessionGeneration()) return null;
        const json = await tokenRequest({
          grant_type: 'refresh_token',
          refresh_token: creds.refreshToken,
          client_id: creds.clientId,
          client_secret: creds.clientSecret,
        }); // shared refresh survives a cancelled screen and persists rotation
        if (generation !== getSessionGeneration() || !applyTokens(creds, json, creds)) return null;
        return access.token;
      } catch (err) {
        // Only drop the saved session when the refresh token is DEFINITIVELY
        // dead (expired/revoked → invalid_grant). Transient or unexpected
        // failures keep the credentials so the next call - or next launch - can
        // recover, instead of silently logging the user out.
        if (err.oauthError === 'invalid_grant' && generation === getSessionGeneration()) {
          logger.warn('MangaDex refresh token expired/revoked - logging out', err);
          logout(creds);
        }
        throw err;
      } finally {
        try { release?.(); } catch (err) { logger.warn('Could not release refresh lock', err); }
        if (refreshing === pending) refreshing = null;
      }
    });
    refreshing = pending;
  }
  return awaitWithSignal(refreshing, signal);
}

function authMessage(status, detail) {
  if (status === 401) return 'Login failed: check your username, password, and client credentials.';
  if (status === 400 && /client/i.test(detail)) {
    return 'Login failed: client not approved yet, or wrong client id / secret.';
  }
  return `Login failed (HTTP ${status}). Check your MangaDex account and try again.`;
}
