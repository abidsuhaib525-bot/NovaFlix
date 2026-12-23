import { resolvePlaybackTarget } from './playback-path';

function proxyUrl(url: URL, proxyBase: string): string {
  const scheme = url.protocol === 'https:' ? 'https' : 'http';
  const path = url.pathname.startsWith('/') ? url.pathname.slice(1) : url.pathname;
  return proxyBase + '/' + scheme + '/' + url.host + '/' + path + url.search;
}

function parseHttpUrl(value: string, base?: string): URL | null {
  try {
    const url = base ? new URL(value, base) : new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.username || url.password || !url.hostname) return null;
    return url;
  } catch { return null; }
}

function rewriteUri(uri: string, proxyBase: string, baseUrl: string): string {
  if (!uri || uri.startsWith('data:') || uri.startsWith('skd:')) return uri;
  const url = parseHttpUrl(uri, baseUrl);
  return url ? proxyUrl(url, proxyBase) : uri;
}

function rewriteHlsTag(line: string, proxyBase: string, baseUrl: string): string {
  return line.replace(/\bURI="([^"]*)"/g, (_whole, uri: string) => 'URI="' + rewriteUri(uri, proxyBase, baseUrl) + '"');
}

export function rewriteHlsPlaylist(playlist: string, proxyBase: string, baseUrl: string): string {
  if (playlist.length > 2_000_000) throw new Error('HLS playlist exceeds the supported size.');
  const base = parseHttpUrl(baseUrl);
  if (!base) throw new Error('HLS base URL is invalid.');
  return playlist.split(/\r?\n/).map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('#')) return rewriteHlsTag(line, proxyBase, base.toString());
    const leading = line.match(/^\s*/)?.[0] ?? '';
    const trailing = line.match(/\s*$/)?.[0] ?? '';
    return leading + rewriteUri(trimmed, proxyBase, base.toString()) + trailing;
  }).join('\n') + '\n';
}

const BARE_CODECS: ReadonlyArray<readonly [string, string]> = [
  ['hev1', 'hev1.1.6.L93.B0'], ['hvc1', 'hvc1.1.6.L93.B0'],
  ['avc1', 'avc1.64001F'], ['avc3', 'avc3.64001F'],
];

function expandBareCodecs(manifest: string): string {
  let result = manifest;
  for (const [bare, full] of BARE_CODECS) {
    result = result.replace('codecs="' + bare + '"', 'codecs="' + full + '"');
  }
  return result;
}

export function filterDashRepresentations(manifest: string, maxHeight: number): string {
  if (!Number.isInteger(maxHeight) || maxHeight <= 0) return manifest;
  const blocks = [...manifest.matchAll(/<Representation\b[\s\S]*?(?:\/>|<\/Representation>)/g)];
  const heights = blocks.map((match) => {
    const value = /\bheight=["'](\d+)["']/.exec(match[0])?.[1];
    return value === undefined ? null : Number(value);
  }).filter((value): value is number => value !== null);
  if (heights.length === 0) return manifest;
  const ceiling = heights.some((height) => height <= maxHeight) ? maxHeight : Math.min(...heights);
  let result = manifest;
  for (let index = blocks.length - 1; index >= 0; index--) {
    const match = blocks[index];
    const height = match?.[0].match(/\bheight=["'](\d+)["']/)?.[1];
    if (match && height !== undefined && Number(height) > ceiling) {
      result = result.slice(0, match.index) + result.slice(match.index + match[0].length);
    }
  }
  return result;
}

export function rewriteDashManifest(manifest: string, proxyBase: string, targetHost: string, subtitleUrls: string[] = [], maxHeight: number | null = null): string {
  if (manifest.length > 2_000_000) throw new Error('DASH manifest exceeds the supported size.');
  if (!targetHost) return manifest;
  let result = maxHeight ? filterDashRepresentations(manifest, maxHeight) : manifest;
  result = expandBareCodecs(result);
  const pinnedHost = targetHost.toLowerCase().replace(/\.$/, '');
  result = result.replace(/https?:\/\/[^\s"'<>]+/gi, (raw) => {
    const url = parseHttpUrl(raw);
    if (!url || url.hostname.toLowerCase() !== pinnedHost) return raw;
    return proxyUrl(url, proxyBase);
  });
  const subtitle = subtitleUrls[0];
  if (subtitle && result.includes('</Period>')) {
    const url = proxyBase + '/sub/' + encodeURIComponent(subtitle);
    const clean = subtitle.split(/[?#]/, 1)[0]?.toLowerCase() ?? '';
    const mime = clean.endsWith('.vtt') ? 'text/vtt' : clean.endsWith('.ass') || clean.endsWith('.ssa') ? 'text/x-ssa' : 'application/x-subrip';
    const block = '<AdaptationSet contentType="text" mimeType="' + mime + '" lang="en"><Role schemeIdUri="urn:mpeg:dash:role:2011" value="subtitle"/><Representation id="sub_en" bandwidth="1000"><BaseURL>' + url + '</BaseURL></Representation></AdaptationSet></Period>';
    result = result.replace('</Period>', block);
  }
  return result;
}

export function isRewrittenPlaybackUrlAllowed(pathAndQuery: string, session: Parameters<typeof resolvePlaybackTarget>[1]): boolean {
  return resolvePlaybackTarget(pathAndQuery, session) !== null;
}

export interface RewrittenPlaybackManifest {
  contentType: 'application/dash+xml' | 'application/vnd.apple.mpegurl';
  body: string;
}

/** Apply the format-specific rewrite used by the proxy response path. */
export function rewritePlaybackManifest(
  body: string,
  targetUrl: string,
  proxyBase: string,
  session: Pick<import('./playback-session').PlaybackSessionRecord, 'target_host' | 'subtitle_urls' | 'max_height'>,
): RewrittenPlaybackManifest | null {
  const target = parseHttpUrl(targetUrl);
  if (!target) return null;
  const path = target.pathname.toLowerCase();
  if (path.endsWith('.m3u8')) {
    return {
      contentType: 'application/vnd.apple.mpegurl',
      body: rewriteHlsPlaylist(body, proxyBase, target.toString()),
    };
  }
  if (path.endsWith('.mpd')) {
    return {
      contentType: 'application/dash+xml',
      body: rewriteDashManifest(body, proxyBase, session.target_host, session.subtitle_urls, session.max_height),
    };
  }
  return null;
}

