import { describe, it, expect, vi, afterEach } from 'vitest';
import { inspect } from 'node:util';
import { fetchWithBackoff, fetchJson } from '../src/lib/fetchWithBackoff.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('fetchWithBackoff', () => {
  it('honors HTTP-date and zero-valued Retry-After headers', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    const date = new Date(Date.now() + 60_000).toUTCString();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('busy', { status: 429, headers: { 'Retry-After': date } }))
      .mockResolvedValueOnce(new Response('busy', { status: 503, headers: { 'Retry-After': '0' } }))
      .mockResolvedValueOnce(new Response('ok'));
    vi.stubGlobal('fetch', fetchMock);
    const pending = fetchWithBackoff('https://x', { retries: 2 });
    await vi.advanceTimersByTimeAsync(59_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(await (await pending).text()).toBe('ok');
  });

  it('surfaces an overflowing Retry-After without a 1ms retry storm', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('busy', {
      status: 429, headers: { 'Retry-After': '2147484' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(fetchJson('https://x')).rejects.toMatchObject({ statusCode: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('excludes private URLs, parser excerpts and nested transport causes from errors', async () => {
    const marker = 'PRIVATE_TEST_MARKER';
    const url = `https://fixture.invalid/${marker}?title=${marker}`;
    const cause = new Error('fetch failed', { cause: new Error(marker) });
    const broken = new ReadableStream({ start(c) { c.error(cause); } });
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response(`{"nested":{"data":${marker}}}`))
      .mockResolvedValueOnce(new Response('error', { status: 403, statusText: marker }))
      .mockRejectedValueOnce(cause)
      .mockResolvedValueOnce(new Response(broken)));
    for (const [statusCode, message] of [
      [502, 'Invalid JSON response.'], [403, 'HTTP 403'],
      [502, 'Network request failed. Check your connection and retry.'],
      [502, 'Could not read the response body.'],
    ]) {
      const error = await fetchJson(url, { retries: 0 }).catch(err => err);
      expect(error).toMatchObject({ name: 'SourceError', statusCode, message });
      expect(error.cause).toBeUndefined();
      expect(inspect(error, { depth: null })).not.toContain(marker);
    }
  });

  it('cancels the body of the final HTTP error', async () => {
    const cancel = vi.fn();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(new ReadableStream({ cancel }), { status: 401 })));
    await expect(fetchJson('https://x')).rejects.toMatchObject({ statusCode: 401 });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('retries on 429 then returns the success response', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('', { status: 429 }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const res = await fetchWithBackoff('https://x', { baseDelayMs: 1, retries: 3 });
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('returns the last response after exhausting retries on 5xx', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('', { status: 500 }));
    vi.stubGlobal('fetch', fetchMock);

    const res = await fetchWithBackoff('https://x', { baseDelayMs: 1, retries: 2 });
    expect(res.status).toBe(500);
    expect(fetchMock).toHaveBeenCalledTimes(3); // initial + 2 retries
  });

  it('does not retry once the caller aborts', async () => {
    const ctrl = new AbortController();
    const fetchMock = vi.fn(async (_url, { signal }) => {
      ctrl.abort();
      const err = new Error('aborted');
      err.name = 'AbortError';
      if (signal?.aborted) throw err;
      throw err;
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchWithBackoff('https://x', { signal: ctrl.signal, retries: 3 })).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('fetchJson throws a typed SourceError on non-2xx', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 404 })));
    await expect(fetchJson('https://x', { retries: 0 })).rejects.toMatchObject({
      name: 'SourceError',
      statusCode: 404,
    });
  });
});
