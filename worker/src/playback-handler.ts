import { resolvePlaybackTarget } from './playback-path';
import { rewritePlaybackManifest } from './playback-rewrite';
import type { PlaybackSessionRecord } from './playback-session';
import { fetchPlaybackSegmentChunked, fetchPlaybackUpstream } from './playback-upstream';

const MAX_BUFFERED_TEXT_BYTES = 2_000_000;

function jsonError(status: number, kind: string, error: string): Response {
  return new Response(JSON.stringify({ error, kind }), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'private, no-store',
    },
  });
}

async function readBoundedBytes(response: Response, limit: number): Promise<Uint8Array | null> {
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
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function readBoundedText(response: Response, limit: number): Promise<string | null> {
  const bytes = await readBoundedBytes(response, limit);
  return bytes === null ? null : new TextDecoder().decode(bytes);
}

interface PlaybackCacheStore {
  get(url: string): Promise<Response | null>;
  put(url: string, contentType: string, body: Uint8Array): Promise<void>;
  claim?(url: string, token: string): Promise<boolean>;
  release?(url: string, token: string): Promise<void>;
}

function subtitleContentType(url: string): string {
  const clean = url.split(/[?#]/, 1)[0]?.toLowerCase() ?? '';
  if (clean.endsWith('.vtt')) return 'text/vtt; charset=utf-8';
  if (clean.endsWith('.ass') || clean.endsWith('.ssa')) return 'text/x-ssa; charset=utf-8';
  if (clean.endsWith('.sub')) return 'application/x-sub';
  return 'text/srt; charset=utf-8';
}

function responseHeaders(source: Headers): Headers {
  const headers = new Headers(source);
  headers.set('cache-control', 'private, no-store');
  headers.set('x-content-type-options', 'nosniff');
  return headers;
}

/**
 * Compose the already-tested path, upstream and manifest primitives into one
 * proxy request handler. The caller must obtain the session from its Durable
 * Object before invoking this function.
 */
export async function handlePlaybackProxyRequest(
  method: string,
  pathAndQuery: string,
  range: string | undefined,
  session: PlaybackSessionRecord,
  proxyBase: string,
  fetcher: typeof fetch = fetch,
  cache?: PlaybackCacheStore,
): Promise<Response> {
  if (method !== 'GET' && method !== 'HEAD') {
    return jsonError(405, 'bad_request', 'Only GET and HEAD are supported.');
  }

  const target = resolvePlaybackTarget(pathAndQuery, session);
  if (!target) return jsonError(403, 'forbidden', 'Host is not allowed for this playback session.');

  const targetUrl = new URL(target.url);
  const isDashSegment = target.kind === 'media' && targetUrl.pathname.toLowerCase().endsWith('.m4s');
  let cacheLockToken: string | null = null;
  if (cache && isDashSegment && method === 'GET' && range === undefined) {
    try {
      const cached = await cache.get(target.url);
      if (cached?.ok) {
        const cachedHeaders = responseHeaders(cached.headers);
        return new Response(cached.body, { status: 200, headers: cachedHeaders });
      }
      if (cache.claim && cache.release) {
        const token = crypto.randomUUID();
        let claimed = await cache.claim(target.url, token);
        if (!claimed) {
          // Another Worker isolate is fetching this exact segment. Poll the
          // Durable Object cache and retry the claim if the owner releases it.
          for (let attempt = 0; attempt < 150 && !claimed; attempt++) {
            await new Promise((resolve) => setTimeout(resolve, 100));
            const ready = await cache.get(target.url);
            if (ready?.ok) {
              const cachedHeaders = responseHeaders(ready.headers);
              return new Response(ready.body, { status: 200, headers: cachedHeaders });
            }
            claimed = await cache.claim(target.url, token);
          }
        }
        if (claimed) {
          cacheLockToken = token;
          const ready = await cache.get(target.url);
          if (ready?.ok) {
            const cachedHeaders = responseHeaders(ready.headers);
            return new Response(ready.body, { status: 200, headers: cachedHeaders });
          }
        }
      }
    } catch { /* cache coordination failure must not block authorized media fetch */ }
  }

  try {
  const upstream = isDashSegment && method === 'GET' && range === undefined
    ? await fetchPlaybackSegmentChunked(session, target, fetcher)
    : await fetchPlaybackUpstream(session, target, method, range, fetcher);
  if (!upstream.ok) return jsonError(upstream.status, upstream.status === 400 ? 'bad_request' : 'upstream', upstream.error);

  if (!upstream.response.ok) {
    const status = upstream.response.status >= 400 && upstream.response.status <= 599
      ? upstream.response.status
      : 502;
    try { await upstream.response.body?.cancel(); } catch { /* best-effort cleanup */ }
    return jsonError(status, 'upstream', 'Upstream media is unavailable.');
  }

  const headers = responseHeaders(upstream.headers);
  if (target.kind === 'subtitle') {
    headers.set('content-type', subtitleContentType(target.url));
    if (method === 'HEAD') {
      try { await upstream.response.body?.cancel(); } catch { /* best-effort cleanup */ }
      return new Response(null, { status: upstream.response.status, headers });
    }
    const body = await readBoundedText(upstream.response, MAX_BUFFERED_TEXT_BYTES);
    if (body === null) return jsonError(502, 'upstream', 'Subtitle response exceeded the supported size or could not be read.');
    headers.delete('content-length');
    return new Response(body, { status: upstream.response.status, headers });
  }

  const path = targetUrl.pathname.toLowerCase();
  const isManifest = path.endsWith('.m3u8') || path.endsWith('.mpd');
  if (isManifest && range !== undefined) {
    try { await upstream.response.body?.cancel(); } catch { /* best-effort cleanup */ }
    return jsonError(400, 'bad_request', 'Byte ranges are not supported for manifests.');
  }

  if (isManifest && method === 'GET') {
    const body = await readBoundedText(upstream.response, MAX_BUFFERED_TEXT_BYTES);
    if (body === null) return jsonError(502, 'upstream', 'Manifest exceeded the supported size or could not be read.');
    try {
      const rewritten = rewritePlaybackManifest(
        body,
        target.url,
        proxyBase,
        session,
      );
      if (!rewritten) return jsonError(502, 'upstream', 'Manifest format could not be identified.');
      headers.set('content-type', rewritten.contentType);
      headers.delete('content-length');
      return new Response(rewritten.body, { status: upstream.response.status, headers });
    } catch {
      return jsonError(502, 'upstream', 'Manifest could not be rewritten safely.');
    }
  }

  if (method === 'HEAD') {
    try { await upstream.response.body?.cancel(); } catch { /* best-effort cleanup */ }
    return new Response(null, { status: upstream.response.status, headers });
  }

  if (cache && isDashSegment && method === 'GET' && range === undefined &&
      upstream.response.status === 200) {
    const declared = upstream.headers.get('content-length');
    const size = declared === null ? null : Number(declared);
    if (size !== null && Number.isSafeInteger(size) && size > 0 && size <= 4 * 1024 * 1024) {
      const bytes = await readBoundedBytes(upstream.response, 4 * 1024 * 1024);
      if (bytes === null) return jsonError(502, 'upstream', 'DASH segment exceeded the bounded cache read limit.');
      try {
        await cache.put(target.url, headers.get('content-type') || 'application/octet-stream', bytes);
      } catch { /* the fetched segment remains playable if cache storage is unavailable */ }
      headers.set('content-length', String(bytes.byteLength));
      const responseBody = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(responseBody).set(bytes);
      return new Response(responseBody, { status: 200, headers });
    }
  }
  return new Response(upstream.response.body, { status: upstream.response.status, headers });
  } finally {
    if (cacheLockToken && cache?.release) {
      try { await cache.release(target.url, cacheLockToken); }
      catch { /* expired lock TTL is the fallback if release cannot be persisted */ }
    }
  }
}
