import type { PlaybackSessionRecord } from './playback-session';
import type { ResolvedPlaybackTarget } from './playback-path';

const REQUEST_TIMEOUT_MS = 20_000;
const RESPONSE_HEADER_ALLOWLIST = [
  'content-type',
  'content-length',
  'content-range',
  'accept-ranges',
  'etag',
  'last-modified',
] as const;

export type PlaybackUpstreamMethod = 'GET' | 'HEAD';

export type PlaybackUpstreamResult =
  | { ok: true; response: Response; headers: Headers }
  | { ok: false; status: 400 | 502; error: string };

function validRange(value: string): boolean {
  if (value.length > 128 || !/^bytes=\d+-\d*$/.test(value)) return false;
  const match = /^bytes=(\d+)-(\d*)$/.exec(value);
  if (!match?.[1]) return false;
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : start;
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && end >= start;
}

/** Build provider headers without leaking credentials to registered subtitle CDNs. */
export function buildPlaybackRequestHeaders(
  session: PlaybackSessionRecord,
  target: ResolvedPlaybackTarget,
  range?: string,
): Headers | null {
  if (range !== undefined && !validRange(range)) return null;
  const headers = new Headers();
  const sameHost = target.host === session.target_host.toLowerCase();
  for (const [name, value] of session.headers) {
    const normalized = name.toLowerCase();
    if (!sameHost && normalized !== 'user-agent' && normalized !== 'referer') continue;
    if (['host', 'connection', 'content-length', 'transfer-encoding', 'cookie',
      'cf-connecting-ip', 'x-forwarded-for', 'x-real-ip'].includes(normalized)) continue;
    try {
      headers.set(normalized, value);
    } catch {
      return null;
    }
  }
  if (range !== undefined && target.kind === 'media') headers.set('range', range);
  return headers;
}

const DASH_RANGE_CHUNK_BYTES = 95 * 1024;
const DASH_RANGE_CONCURRENCY = 6;
// Cloudflare Workers Free allows 50 external subrequests per invocation.
// Keep the full segment fetch (including its first range) within that ceiling.
const MAX_DASH_RANGE_REQUESTS = 50;
const MAX_DASH_SEGMENT_BYTES = DASH_RANGE_CHUNK_BYTES * MAX_DASH_RANGE_REQUESTS;

async function readLimitedBody(response: Response, limit: number): Promise<Uint8Array | null> {
  const declared = response.headers.get('content-length');
  if (declared !== null) {
    const size = Number(declared);
    if (!Number.isSafeInteger(size) || size < 0 || size > limit) {
      try { await response.body?.cancel(); } catch { /* best-effort cleanup */ }
      return null;
    }
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > limit) {
        await reader.cancel();
        return null;
      }
      chunks.push(part.value);
    }
  } catch {
    try { await reader.cancel(); } catch { /* best-effort cleanup */ }
    return null;
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const output = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(output).set(bytes);
  return output;
}

function parseContentRange(value: string | null): { start: number; end: number; total: number } | null {
  const match = value?.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  if (![start, end, total].every(Number.isSafeInteger) || start < 0 || end < start ||
      total <= end || total > MAX_DASH_SEGMENT_BYTES) return null;
  return { start, end, total };
}

/**
 * Reassemble large CMAF segments from bounded parallel byte ranges. This
 * mirrors the Rust CDN workaround while validating every returned range
 * before joining bytes, so short or overlapping chunks cannot corrupt output.
 */
export async function fetchPlaybackSegmentChunked(
  session: PlaybackSessionRecord,
  target: ResolvedPlaybackTarget,
  fetcher: typeof fetch = fetch,
): Promise<PlaybackUpstreamResult> {
  const firstEnd = DASH_RANGE_CHUNK_BYTES - 1;
  const first = await fetchPlaybackUpstream(
    session, target, 'GET', `bytes=0-${firstEnd}`, fetcher,
  );
  if (!first.ok) return first;
  if (!first.response.ok) return first;
  if (first.response.status !== 206) {
    const bytes = await readLimitedBody(first.response, MAX_DASH_SEGMENT_BYTES);
    if (bytes === null) return { ok: false, status: 502, error: 'DASH segment exceeded the Worker range-request safety limit.' };
    const headers = new Headers(first.headers);
    headers.set('content-type', 'video/iso.segment');
    headers.set('content-length', String(bytes.byteLength));
    return { ok: true, response: new Response(toArrayBuffer(bytes), { status: 200, headers }), headers };
  }

  const firstRange = parseContentRange(first.response.headers.get('content-range'));
  const firstBytes = await readLimitedBody(first.response, DASH_RANGE_CHUNK_BYTES);
  if (!firstRange || firstRange.start !== 0 || firstRange.end - firstRange.start + 1 !== firstBytes?.byteLength ||
      !firstBytes || firstBytes.byteLength === 0) {
    return { ok: false, status: 502, error: 'Upstream returned an invalid initial DASH byte range.' };
  }
  if (firstRange.total === firstBytes.byteLength) {
    const headers = new Headers(first.headers);
    headers.set('content-type', 'video/iso.segment');
    headers.set('content-length', String(firstBytes.byteLength));
    return { ok: true, response: new Response(toArrayBuffer(firstBytes), { status: 200, headers }), headers };
  }

  const ranges: Array<{ start: number; end: number }> = [];
  for (let start = firstBytes.byteLength; start < firstRange.total; start += DASH_RANGE_CHUNK_BYTES) {
    ranges.push({ start, end: Math.min(start + DASH_RANGE_CHUNK_BYTES - 1, firstRange.total - 1) });
  }
  if (ranges.length + 1 > MAX_DASH_RANGE_REQUESTS) {
    return { ok: false, status: 502, error: 'DASH segment would exceed the Worker external-subrequest budget.' };
  }
  const chunks: Uint8Array[] = [firstBytes];
  for (let offset = 0; offset < ranges.length; offset += DASH_RANGE_CONCURRENCY) {
    const batch = ranges.slice(offset, offset + DASH_RANGE_CONCURRENCY);
    const results = await Promise.all(batch.map(async ({ start, end }) => {
      const part = await fetchPlaybackUpstream(
        session, target, 'GET', `bytes=${start}-${end}`, fetcher,
      );
      if (!part.ok || !part.response.ok || part.response.status !== 206) {
        if (part.ok) {
          try { await part.response.body?.cancel(); } catch { /* best-effort cleanup */ }
        }
        return null;
      }
      const contentRange = parseContentRange(part.response.headers.get('content-range'));
      const bytes = await readLimitedBody(part.response, DASH_RANGE_CHUNK_BYTES);
      if (!contentRange || contentRange.start !== start || contentRange.end !== end ||
          contentRange.total !== firstRange.total || !bytes ||
          bytes.byteLength !== end - start + 1) return null;
      return bytes;
    }));
    if (results.some((part) => part === null)) {
      return { ok: false, status: 502, error: 'Upstream returned an incomplete or inconsistent DASH byte range.' };
    }
    chunks.push(...results as Uint8Array[]);
  }

  const assembled = new Uint8Array(firstRange.total);
  let position = 0;
  for (const chunk of chunks) {
    assembled.set(chunk, position);
    position += chunk.byteLength;
  }
  if (position !== firstRange.total) {
    return { ok: false, status: 502, error: 'DASH segment assembly did not match the advertised length.' };
  }
  const headers = new Headers(first.headers);
  headers.set('content-type', 'video/iso.segment');
  headers.set('content-length', String(assembled.byteLength));
  headers.set('accept-ranges', 'bytes');
  return { ok: true, response: new Response(assembled, { status: 200, headers }), headers };
}

/**
 * Fetch one already-authorized target. Redirects are deliberately not followed:
 * a 3xx response is surfaced as a gateway error until redirect targets can be
 * independently parsed and checked against the session host policy.
 */
export async function fetchPlaybackUpstream(
  session: PlaybackSessionRecord,
  target: ResolvedPlaybackTarget,
  method: PlaybackUpstreamMethod,
  range?: string,
  fetcher: typeof fetch = fetch,
): Promise<PlaybackUpstreamResult> {
  const headers = buildPlaybackRequestHeaders(session, target, range);
  if (!headers) return { ok: false, status: 400, error: 'Invalid upstream request headers or byte range.' };

  let response: Response;
  try {
    response = await fetcher(target.url, {
      method,
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, status: 502, error: 'Upstream request failed or timed out.' };
  }

  if (response.status >= 300 && response.status < 400) {
    try { await response.body?.cancel(); } catch { /* best-effort cleanup */ }
    return { ok: false, status: 502, error: 'Upstream redirects are not permitted.' };
  }

  const safeHeaders = new Headers();
  for (const name of RESPONSE_HEADER_ALLOWLIST) {
    const value = response.headers.get(name);
    if (value !== null) safeHeaders.set(name, value);
  }
  return { ok: true, response, headers: safeHeaders };
}
