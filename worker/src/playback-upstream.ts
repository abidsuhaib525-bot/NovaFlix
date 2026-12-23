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
  if (value.length > 128 || !/^bytes=\d+-\d*$/.test(value)) return false;
  const match = /^bytes=(\d+)-(\d*)$/.exec(value);
function validRange(value: string): boolean {
  if (value.length > 128 || !/^bytes=\\d+-\\d*$/.test(value)) return false;
  const match = /^bytes=(\\d+)-(\\d*)$/.exec(value);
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
    // These are forbidden or hop-by-hop in the Worker fetch runtime.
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
