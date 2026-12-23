import type { PlaybackSessionRecord } from './playback-session';

export type PlaybackTargetKind = 'media' | 'subtitle';

export interface ResolvedPlaybackTarget {
  url: string;
  host: string;
  kind: PlaybackTargetKind;
}

function decodeComponent(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

/**
 * Decode the URL suffix used by the Rust proxy:
 *   /https/host/path?query
 *   /http/host/path?query
 *   /sub/<percent-encoded absolute URL>
 *
 * This function only resolves and authorizes a target. It does not fetch it.
 * Callers must still use redirect: 'manual' and revalidate any redirect.
 */
export function resolvePlaybackTarget(
  pathAndQuery: string,
  session: Pick<PlaybackSessionRecord, 'target_host' | 'subtitle_urls'>,
): ResolvedPlaybackTarget | null {
  if (typeof pathAndQuery !== 'string' || !pathAndQuery.startsWith('/') ||
      pathAndQuery.length > 8192 || pathAndQuery.includes('\\')) return null;

  let rawTarget: string;
  let kind: PlaybackTargetKind = 'media';

  if (pathAndQuery.startsWith('/sub/')) {
    kind = 'subtitle';
    const encoded = pathAndQuery.slice('/sub/'.length);
    const decoded = decodeComponent(encoded);
    if (!decoded) return null;
    rawTarget = decoded;
  } else {
    const match = /^\/(https|http)\/([^/?#]+)(?:\/([^#]*))?$/.exec(pathAndQuery);
    if (!match) return null;
    const scheme = match[1];
    const authority = match[2];
    if (!scheme || !authority) return null;
    const remainder = match[3] ?? '';
    // Encoded separators in the authority create parser ambiguity. Reject them.
    if (/%2f|%5c/i.test(authority) || authority.includes('@')) return null;
    rawTarget = `${scheme}://${authority}/${remainder}`;
  }

  let target: URL;
  try {
    target = new URL(rawTarget);
  } catch {
    return null;
  }
  if (target.protocol !== 'https:' || target.username || target.password || target.port ||
      !target.hostname || target.hostname.endsWith('.')) return null;

  const host = target.hostname.toLowerCase();
  const allowedHosts = new Set([
    session.target_host.toLowerCase().replace(/\.$/, ''),
    ...session.subtitle_urls.map((entry) => {
      try { return new URL(entry).hostname.toLowerCase().replace(/\.$/, ''); }
      catch { return ''; }
    }),
  ]);
  if (!allowedHosts.has(host)) return null;

  return { url: target.toString(), host, kind };
}
