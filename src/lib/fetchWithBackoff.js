import { SourceError } from './AppError.js';

let requestSession = null;

// Screen cancellation only detaches shared work. The CLI owns the HTTP lifetime
// across Ink/viewer handoffs, and closes it once the whole app is leaving.
export function beginRequestSession() {
  requestSession = new AbortController();
  return requestSession;
}

export function endRequestSession(session) {
  session?.abort(new DOMException('Application closed', 'AbortError'));
}

function joinSignals(signals) {
  const active = signals.filter(Boolean);
  if (typeof AbortSignal.any === 'function') {
    return { signal: AbortSignal.any(active), cleanup: () => {} };
  }
  // AbortSignal.any arrived in Node 20.3; retain support for earlier Node 20.
  const ctrl = new AbortController();
  const listeners = [];
  for (const signal of active) {
    if (signal.aborted) {
      ctrl.abort(signal.reason);
      break;
    }
    const onAbort = () => ctrl.abort(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    listeners.push([signal, onAbort]);
  }
  const cleanup = () => {
    for (const [signal, listener] of listeners) signal.removeEventListener('abort', listener);
  };
  return { signal: ctrl.signal, cleanup };
}

// fetch resolves at the headers. Retain the deadline and cancellation through
// the final body byte without buffering chapter images or replaying writes.
function keepBodySignal(response, signal, cleanup) {
  if (!response.body?.getReader) {
    cleanup();
    return response;
  }
  const reader = response.body.getReader();
  let abort;
  let finished = false;
  function finish() {
    finished = true;
    signal.removeEventListener('abort', abort);
    cleanup();
  }
  const body = new ReadableStream({
    start(controller) {
      abort = () => {
        finish();
        controller.error(signal.reason);
        reader.cancel(signal.reason).catch(() => {});
      };
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (finished) return;
        if (done) { finish(); controller.close(); }
        else controller.enqueue(value);
      } catch {
        if (finished) return;
        finish();
        controller.error(new SourceError('Could not read the response body.'));
      }
    },
    async cancel(reason) {
      finish();
      await reader.cancel(reason);
    },
  });
  const wrapped = new Response(body, {
    status: response.status, statusText: response.statusText, headers: response.headers,
  });
  // Preserve fetch metadata when wrapping the body.
  for (const key of ['url', 'redirected', 'type']) {
    Object.defineProperty(wrapped, key, { value: response[key] });
  }
  return wrapped;
}

function retryDelay(header, fallback) {
  const value = header?.trim();
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  if (/^[A-Za-z]{3,},? /.test(value)) {
    const date = Date.parse(value);
    if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  }
  return fallback();
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(signal.reason ?? new Error('aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// Global fetch + retries on 429/5xx with exponential backoff, honouring
// Retry-After, plus a hard per-attempt timeout. Caller-supplied AbortSignal
// short-circuits retries (used by the hooks' cancelled-flag guard).
export async function fetchWithBackoff(url, options = {}) {
  const {
    retries = 4,
    baseDelayMs = 500,
    maxDelayMs = 8_000,
    timeoutMs = 20_000,
    signal: extSignal,
    beforeAttempt,
    ...fetchOpts
  } = options;
  const sessionSignal = requestSession?.signal;
  const wait = async (delay) => {
    const joined = joinSignals([extSignal, sessionSignal]);
    try { await sleep(delay, joined.signal); } finally { joined.cleanup(); }
  };

  let attempt = 0;
  const backoff = () => Math.min(maxDelayMs, baseDelayMs * 2 ** attempt + Math.random() * 200);
  for (;;) {
    if (extSignal?.aborted) throw extSignal.reason;
    if (sessionSignal?.aborted) throw sessionSignal.reason;
    // A delayed retry must still have permission to send the request.
    beforeAttempt?.();
    const ctrl = new AbortController();
    const joined = joinSignals([ctrl.signal, extSignal, sessionSignal]);
    let bodyOwnsCleanup = false;
    const timer = setTimeout(() => ctrl.abort(new SourceError(`Request timed out after ${timeoutMs}ms`)), timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      joined.cleanup();
    };

    try {
      const res = await fetch(url, { ...fetchOpts, signal: joined.signal });

      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        const delay = retryDelay(res.headers.get('retry-after'), backoff);
        // Node converts an overflowing timer to 1 ms. Surface the server's
        // response instead of immediately hammering a rate-limited service.
        if (delay <= 0x7fff_ffff) {
          attempt += 1;
          try { await res.body?.cancel(); } catch { /* already consumed - ignore */ }
          cleanup();
          await wait(delay);
          continue;
        }
      }
      const wrapped = keepBodySignal(res, joined.signal, cleanup);
      bodyOwnsCleanup = true;
      timer.unref?.(); // an abandoned response must not hold an otherwise idle CLI open
      return wrapped;
    } catch {
      // Caller cancelled - propagate without retrying.
      if (extSignal?.aborted) throw extSignal.reason;
      if (sessionSignal?.aborted) throw sessionSignal.reason;
      if (attempt < retries) {
        const delay = backoff();
        attempt += 1;
        cleanup();
        await wait(delay);
        continue;
      }
      if (ctrl.signal.aborted) throw ctrl.signal.reason;
      // At-home URLs embed tokens. Fetch errors and their nested causes can
      // repeat the URL, request headers, or even fragments of the response.
      throw new SourceError('Network request failed. Check your connection and retry.');
    } finally {
      if (!bodyOwnsCleanup) cleanup();
    }
  }
}

// Convenience JSON wrapper that throws a typed error on non-2xx.
export async function readJsonResponse(res, { signal, allowNoContent = false } = {}) {
  if (!res.ok) {
    try { await res.body?.cancel(); } catch { /* preserve the HTTP status */ }
    throw new SourceError(`HTTP ${res.status}`, { meta: { statusCode: res.status } });
  }
  if (allowNoContent && (res.status === 204 || res.status === 205)) return {};
  try {
    return await res.json();
  } catch (err) {
    if (signal?.aborted) throw signal.reason;
    if (err?.name === 'AbortError' || err instanceof SourceError) throw err;
    // Even a nested parser error can include a fragment of a private body.
    // Drop the cause so logging or inspecting this error remains safe.
    const message = err?.name === 'SyntaxError' ? 'Invalid JSON response.' : 'Could not read the response body.';
    throw new SourceError(message);
  }
}

export async function fetchJson(url, options = {}) {
  const res = await fetchWithBackoff(url, options);
  return readJsonResponse(res, { signal: options.signal });
}
