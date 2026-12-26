const DEFAULT_BASE_URL = 'https://4khdhub.one/';
const MAX_HTML_BYTES = 2 * 1024 * 1024;

interface CatalogItem {
  id: { provider: 'fourkhdhub'; value: string };
  title: string;
  media_type: 'movie' | 'series';
  year: string | null;
  poster_url: string | null;
  season_count: number | null;
}

function safeBaseUrl(raw?: string): URL {
  let url: URL;
  try {
    url = new URL(raw?.trim() || DEFAULT_BASE_URL);
  } catch {
    throw new Error('invalid 4KHDHub base URL');
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  const ipLiteral = host.includes(':') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);
  if (url.protocol !== 'https:' || !host || ipLiteral || url.username || url.password ||
      (url.port && url.port !== '443') || url.search || url.hash ||
      host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') ||
      host.endsWith('.internal') || host.endsWith('.home.arpa') || host.endsWith('.test') ||
      host.endsWith('.invalid') || host.endsWith('.example')) {
    throw new Error('4KHDHub base URL must be a public HTTPS origin');
  }
  url.pathname = url.pathname.endsWith('/') ? url.pathname : url.pathname + '/';
  return url;
}

function decodeHtmlCodePoint(raw: string, radix = 10): string {
  const point = radix === 16 ? Number.parseInt(raw, 16) : Number(raw);
  if (!Number.isInteger(point) || point < 0 || point > 0x10ffff ||
      (point >= 0xd800 && point <= 0xdfff)) return '\uFFFD';
  return String.fromCodePoint(point);
}

function decodeHtml(value: string): string {
  return value
    .replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_, n: string) => decodeHtmlCodePoint(n))
    .replace(/&#x([\da-f]+);/gi, (_, n: string) => decodeHtmlCodePoint(n, 16));
}

function textContent(html: string): string {
  return decodeHtml(html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')).trim();
}

function attr(tag: string, name: string): string | null {
  const pattern = new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const match = tag.match(pattern);
  return match ? decodeHtml(match[1] ?? match[2] ?? match[3] ?? '') : null;
}

function yearFrom(text: string): string | null {
  return text.match(/(?:^|\D)((?:19|20)\d{2})(?:\D|$)/)?.[1] ?? null;
}

function seasonCount(text: string): number | null {
  const match = text.match(/(\d+)\s+seasons?/i);
  return match ? Number(match[1]) : null;
}

function parseCards(base: URL, html: string): CatalogItem[] {
  const results: CatalogItem[] = [];
  const seen = new Set<string>();
  const cards = html.match(/<a\b(?=[^>]*\bclass\s*=\s*["'][^"']*\bmovie-card\b)[^>]*>[\s\S]*?<\/a>/gi) ?? [];
  for (const card of cards) {
    const opening = card.match(/^<a\b[^>]*>/i)?.[0] ?? '';
    const href = attr(opening, 'href');
    if (!href) continue;
    let url: URL;
    try { url = new URL(href, base); } catch { continue; }
    if (url.origin !== base.origin || !url.pathname.startsWith('/')) continue;
    const titleHtml = card.match(/<[^>]*class=["'][^"']*\bmovie-card-title\b[^"']*["'][^>]*>([\s\S]*?)<\/[^>]+>/i)?.[1] ?? '';
    const title = textContent(titleHtml);
    if (!title || title.length > 300 || seen.has(url.pathname)) continue;
    const metaHtml = card.match(/<[^>]*class=["'][^"']*\bmovie-card-meta\b[^"']*["'][^>]*>([\s\S]*?)<\/[^>]+>/i)?.[1] ?? '';
    const meta = textContent(metaHtml);
    const imageTag = card.match(/<img\b[^>]*>/i)?.[0] ?? '';
    const imageSrc = attr(imageTag, 'src') ?? attr(imageTag, 'data-src');
    let poster: string | null = null;
    if (imageSrc) {
      try {
        const imageUrl = new URL(imageSrc, base);
        if (imageUrl.protocol === 'https:' && imageUrl.origin === base.origin) poster = imageUrl.toString();
      } catch { /* ignore invalid poster URLs */ }
    }
    seen.add(url.pathname);
    results.push({
      id: { provider: 'fourkhdhub', value: url.pathname },
      title,
      media_type: url.pathname.includes('-series-') ? 'series' : 'movie',
      year: yearFrom(meta),
      poster_url: poster,
      season_count: seasonCount(meta),
    });
    if (results.length >= 100) break;
  }
  return results;
}


interface Episode { season: number; number: number; title: string | null; overview: string | null }
interface Season { number: number; episodes: Episode[] }
interface MediaDetails {
  id: { provider: 'fourkhdhub'; value: string }; title: string; media_type: 'movie' | 'series';
  year: string | null; description: string | null; tagline: string | null; imdb_rating: string | null;
  director: string | null; stars: string | null; prints: string | null; audios: string | null;
  poster_url: string | null; duration: string | null; genres: string[]; seasons: Season[]; dubs: [];
}
interface Release {
  provider: 'fourkhdhub'; filename: string; quality: string | null; codec: string | null;
  language: string | null; size_bytes: number | null; season: number | null; episode: number | null;
  mirrors: { label: string; resolver_url: string; headers: [string, string][]; direct_file: boolean }[];
  resource_id: null;
}

async function fetchHtml(url: URL): Promise<string> {
  const response = await fetch(url, {
    headers: { accept: 'text/html,application/xhtml+xml', 'user-agent': 'Mozilla/5.0 NovaFlix/1.0' },
    redirect: 'manual', signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok || response.status >= 300) {
    try { await response.body?.cancel(); } catch { /* best-effort cleanup */ }
    throw new Error(`upstream HTTP ${response.status}`);
  }
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (declared > MAX_HTML_BYTES) {
    try { await response.body?.cancel(); } catch { /* best-effort cleanup */ }
    throw new Error('upstream response exceeded size limit');
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > MAX_HTML_BYTES) {
        await reader.cancel();
        throw new Error('upstream response exceeded size limit');
      }
      chunks.push(part.value);
    }
  } catch (error) {
    try { await reader.cancel(); } catch { /* best-effort cleanup */ }
    throw error;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(bytes);
}

function classText(html: string, className: string): string | null {
  const escaped = className.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = html.match(new RegExp(`<[^>]*class=["'][^"']*\\b${escaped}\\b[^"']*["'][^>]*>([\\s\\S]*?)<\\/[^>]+>`, 'i'));
  const value = match ? textContent(match[1] ?? '') : '';
  return value || null;
}

function classBlocks(html: string, className: string): string[] {
  const opening = new RegExp(`<([a-z][\\w:-]*)\\b(?=[^>]*\\bclass=["'][^"']*\\b${className}\\b)[^>]*>`, 'gi');
  const blocks: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = opening.exec(html)) !== null) {
    const tag = match[1];
    const token = new RegExp(`<\\/?${tag}\\b[^>]*>`, 'gi');
    token.lastIndex = opening.lastIndex;
    let depth = 1, end = html.length, part: RegExpExecArray | null;
    while ((part = token.exec(html)) !== null) {
      if (part[0].startsWith('</')) depth--;
      else if (!part[0].endsWith('/>')) depth++;
      if (depth === 0) { end = token.lastIndex; break; }
    }
    blocks.push(html.slice(match.index, end));
    opening.lastIndex = end;
  }
  return blocks;
}

function metadata(html: string, label: string): string | null {
  for (const block of classBlocks(html, 'metadata-item')) {
    if (classText(block, 'metadata-label') === label) return classText(block, 'metadata-value');
  }
  return null;
}
function safePageUrl(base: URL, id: string): URL {
  if (!id.startsWith('/') || id.startsWith('//') || id.length > 512 || /[\r\n]/.test(id)) {
    throw new Error('invalid 4KHDHub media identifier');
  }
  const url = new URL(id, base);
  if (url.origin !== base.origin || url.search || url.hash) throw new Error('invalid 4KHDHub media identifier');
  return url;
}

function firstYear(value: string | null): string | null {
  return value?.match(/(?:^|\D)((?:19|20)\d{2})(?:\D|$)/)?.[1] ?? null;
}

function parseEpisode(value: string): { season: number; episode: number } | null {
  const match = value.match(/\bS(\d{1,3})E(\d{1,4})\b/i);
  if (!match) return null;
  const season = Number(match[1]), episode = Number(match[2]);
  return season > 0 && episode > 0 ? { season, episode } : null;
}

function safeMirror(value: string, base: URL): string | null {
  if (!value || value.length > 8192) return null;
  try {
    const url = new URL(value, base);
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    const ipLiteral = host.includes(':') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);
    if (url.protocol !== 'https:' || !host || ipLiteral || url.username || url.password ||
        (url.port && url.port !== '443') || host === 'localhost' || host.endsWith('.localhost') ||
        host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.home.arpa') ||
        host.endsWith('.test') || host.endsWith('.invalid') || host.endsWith('.example') ||
        /logout/i.test(url.pathname)) return null;
    return url.toString();
  } catch { return null; }
}

// Resolver classification uses exact known provider domains. Substring checks such as
// host.includes('hubcloud.') misclassify attacker-controlled names like hubcloud.attacker.tld.
function isHubCloudHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return ['hubcloud.ist', 'hubcloud.cx', 'hubcloud.fans'].some(
    (domain) => host === domain || host.endsWith('.' + domain),
  );
}

function isResolverHost(hostname: string): boolean {
  return isHubCloudHost(hostname);
}

function decodeBase64Utf8(value: string): string | null {
  if (!value || value.length > 65_536 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    return null;
  }
  try {
    const binary = atob(value);
    if (binary.length > 48_000) return null;
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function rot13(value: string): string {
  return value.replace(/[a-zA-Z]/g, (character) => {
    const code = character.charCodeAt(0);
    const base = code >= 97 ? 97 : 65;
    return String.fromCharCode(base + ((code - base + 13) % 26));
  });
}

// Mirrors the source resolver's nested Base64 -> Base64 -> ROT13 ->
// Base64 -> JSON.o -> Base64 decoding, but never fetches the decoded URL.
export function extractGreenMotorsTarget(html: string): string | null {
  if (html.length > MAX_HTML_BYTES) return null;
  const match = html.match(/\bs\(\s*(['"])o\1\s*,\s*(['"])([A-Za-z0-9+/=]+)\2/);
  const payload = match?.[3];
  if (!payload) return null;

  const first = decodeBase64Utf8(payload);
  if (!first) return null;
  const second = decodeBase64Utf8(first);
  if (!second) return null;
  const third = decodeBase64Utf8(rot13(second));
  if (!third) return null;

  let parsed: unknown;
  try { parsed = JSON.parse(third); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || !('o' in parsed) ||
      typeof (parsed as { o?: unknown }).o !== 'string') return null;

  const target = decodeBase64Utf8((parsed as { o: string }).o);
  if (!target) return null;
  try {
    const url = new URL(target);
    return safeMirror(url.toString(), new URL('https://4khdhub.one/'));
  } catch {
    return null;
  }
}



function isPixelDrainHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return ['pixeldrain.com', 'pixeldrain.dev'].some(
    (domain) => host === domain || host.endsWith('.' + domain),
  );
}

function pixelDrainApiUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (!isPixelDrainHost(url.hostname)) return null;
    let id: string;
    if (url.pathname.startsWith('/u/')) id = url.pathname.slice(3).replace(/^\/+|\/+$/g, '');
    else if (url.pathname.startsWith('/api/file/')) id = url.pathname.slice('/api/file/'.length).replace(/^\/+|\/+$/g, '');
    else return null;
    if (!id || !/^[A-Za-z0-9_-]+$/.test(id)) return null;
    return `https://${url.hostname}/api/file/${id}?download`;
  } catch {
    return null;
  }
}

function isWatchOnlineWrapper(raw: string): boolean {
  try {
    const wrapper = new URL(raw);
    const host = wrapper.hostname.toLowerCase().replace(/\.$/, '');
    return (host === 'pages.dev' || host.endsWith('.pages.dev')) && wrapper.searchParams.has('u');
  } catch {
    return false;
  }
}

function unwrapWatchOnlineUrl(raw: string): string | null {
  try {
    if (!isWatchOnlineWrapper(raw)) return null;
    const wrapper = new URL(raw);
    const encoded = wrapper.searchParams.get('u');
    if (!encoded || encoded.length > 8192) return null;
    const decoded = decodeBase64Utf8(encoded);
    if (!decoded) return null;
    return safeMirror(decoded, new URL('https://4khdhub.one/'));
  } catch {
    return null;
  }
}

function mirrorPriority(url: string, label: string, intent: 'playback' | 'download'): number {
  const value = `${url} ${label}`.toLowerCase();
  if (value.includes('pixel.hubcloud.') || value.includes('googleusercontent.com') ||
      value.includes('cloudflarestorage.com') || value.includes('r2.cloudflarestorage.com') ||
      value.includes('fsl server') || value.includes('r2.dev') ||
      (intent === 'download' && value.includes('workers.dev')) || value.includes('watch online') ||
      (intent === 'playback' && value.includes('googlevideo.com'))) return 0;
  if (value.includes('storage.googleapis.com') || value.includes('hubcloud.cx/re/') ||
      value.includes('hubcloud.fans/re/')) return 1;
  if (value.includes('pixeldrain')) return 2;
  if ((intent === 'download' && value.includes('googlevideo.com')) ||
      value.includes('testzip.php') || value.includes('vcloud.php') ||
      value.includes('drive.php') || value.includes('gpdl.')) return 3;
  return 4;
}

export interface HubCloudCandidate {
  url: string;
  label: string;
  priority: number;
}

// Extracts candidate links only. It does not follow redirects or request media.
export function extractHubCloudCandidates(
  html: string,
  intent: 'playback' | 'download' = 'playback',
): HubCloudCandidate[] {
  if (html.length > MAX_HTML_BYTES) return [];
  const candidates: HubCloudCandidate[] = [];
  const seen = new Set<string>();
  const add = (raw: string, label: string) => {
    let absolute: string;
    try { absolute = new URL(raw).toString(); } catch { return; }
    const wrapped = isWatchOnlineWrapper(absolute);
    const unwrapped = wrapped ? unwrapWatchOnlineUrl(absolute) : null;
    if (wrapped && !unwrapped) return;
    const safe = unwrapped ?? safeMirror(absolute, new URL('https://4khdhub.one/'));
    if (!safe) return;
    const normalized = pixelDrainApiUrl(safe) ?? safe;
    if (seen.has(normalized)) return;
    seen.add(normalized);
    const cleanLabel = textContent(label).slice(0, 120) || 'Direct';
    candidates.push({ url: normalized, label: cleanLabel, priority: mirrorPriority(normalized, cleanLabel, intent) });
  };

  const anchors = html.match(/<a\b[^>]*>[\s\S]*?<\/a>/gi) ?? [];
  for (const anchor of anchors) {
    const opening = anchor.match(/^<a\b[^>]*>/i)?.[0] ?? '';
    const href = attr(opening, 'href');
    if (href) add(href, anchor.replace(/^<a\b[^>]*>/i, '').replace(/<\/a>$/i, ''));
    if (candidates.length >= 100) break;
  }

  if (candidates.length < 100) {
    for (const prefix of ['https://pixeldrain.dev/u/', 'https://pixeldrain.com/u/',
      'https://pixeldrain.dev/api/file/', 'https://pixeldrain.com/api/file/']) {
      let remainder = html;
      while (remainder.length && candidates.length < 100) {
        const offset = remainder.indexOf(prefix);
        if (offset < 0) break;
        const candidate = remainder.slice(offset).split(/["'\s<\\]/, 1)[0] ?? '';
        add(candidate, 'PixelDrain');
        remainder = remainder.slice(offset + Math.max(candidate.length, prefix.length));
      }
    }
  }

  return candidates.sort((a, b) => a.priority - b.priority).slice(0, 100);
}

function quality(value: string): string | null {
  const upper = value.toUpperCase();
  if (/\b(?:2160P|4K|UHD)\b/.test(upper)) return '2160p';
  if (/\b(?:1080P|FHD)\b/.test(upper)) return '1080p';
  if (/\b720P\b/.test(upper)) return '720p';
  if (/\b480P\b/.test(upper)) return '480p';
  return null;
}

function codec(value: string): string | null {
  const upper = value.toUpperCase();
  if (/\bAV1\b/.test(upper)) return 'AV1';
  if (/H\.?265|X265|HEVC/.test(upper)) return 'H.265';
  if (/H\.?264|X264|AVC/.test(upper)) return 'H.264';
  if (/\bREMUX\b/.test(upper)) return 'REMUX';
  return null;
}

function language(value: string): string | null {
  const names = ['Hindi','English','Tamil','Telugu','Kannada','Malayalam','Bengali','Marathi','Punjabi','Gujarati','Urdu','Japanese','Korean','Chinese','Spanish','French','German','Italian','Portuguese','Russian','Arabic','Turkish'];
  const found = names.filter(name => new RegExp(`\\b${name}\\b`, 'i').test(value));
  return found.length ? [...new Set(found)].join(', ') :
    /multi[- ]audio/i.test(value) ? 'Multi Audio' : /dual[- ]audio/i.test(value) ? 'Dual Audio' : null;
}

function sizeBytes(value: string): number | null {
  const match = value.match(/(\d+(?:\.\d+)?)\s*(GB|MB|KB|TB)\b/i);
  if (!match) return null;
  const units: Record<string, number> = { KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 };
  const multiplier = units[match[2]?.toUpperCase() ?? ''];
  if (!multiplier) return null;
  const bytes = Number(match[1] ?? 0) * multiplier;
  return Number.isSafeInteger(Math.round(bytes)) ? Math.round(bytes) : null;
}

export async function fetchFourKHdHubPage(id: string, configuredBase?: string): Promise<{ base: URL; html: string }> {
  const base = safeBaseUrl(configuredBase);
  const html = await fetchHtml(safePageUrl(base, id));
  return { base, html };
}

export function parseFourKHdHubDetails(id: string, html: string, base: URL): MediaDetails {
  const h1 = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1];
  const rawTitle = classText(html, 'movie-title') ??
    (h1 ? textContent(h1) : null) ??
    html.match(/<meta[^>]*property=["']og:title["'][^>]*content=["']([^"']+)["']/i)?.[1] ??
    html.match(/<meta[^>]*content=["']([^"']+)["'][^>]*property=["']og:title["']/i)?.[1];
  if (!rawTitle) throw new Error('4KHDHub title missing');
  const title = rawTitle.replace(/\s*\(?(?:19|20)\d{2}\)?\s*$/, '').trim();
  const isSeries = id.includes('-series-');
  const desc = classText(html, 'content-section') ?? html.match(/<meta[^>]*name=["']description["'][^>]*content=["']([^"']+)["']/i)?.[1] ?? null;
  const posterRaw = html.match(/<meta[^>]*property=["']og:image["'][^>]*content=["']([^"']+)["']/i)?.[1] ??
    html.match(/<meta[^>]*content=["']([^"']+)["'][^>]*property=["']og:image["']/i)?.[1];
  let poster: string | null = null;
  if (posterRaw) { try { const u = new URL(decodeHtml(posterRaw), base); if (u.protocol === 'https:' && u.origin === base.origin) poster = u.toString(); } catch {} }
  const episodeBlocks = classBlocks(html, 'episode-download-item');
  const seasonsMap = new Map<number, Set<number>>();
  for (const block of episodeBlocks) {
    const file = classText(block, 'episode-file-title') ?? '';
    const ep = parseEpisode(file);
    if (!ep) continue;
    const set = seasonsMap.get(ep.season) ?? new Set<number>(); set.add(ep.episode); seasonsMap.set(ep.season, set);
  }
  const seasons = [...seasonsMap.entries()].sort(([a],[b])=>a-b).map(([number, episodes])=>({
    number, episodes:[...episodes].sort((a,b)=>a-b).map(n=>({season:number,number:n,title:null,overview:null}))
  }));
  const posterUrl = poster;
  const rawGenres = classBlocks(html, 'badge-outline');
  const genres = rawGenres.map(block=>textContent(block)).filter(v=>/^(action|adventure|animation|comedy|crime|documentary|drama|family|fantasy|history|horror|music|mystery|romance|science fiction|sci-fi|thriller|war|western)$/i.test(v));
  const releaseYear = firstYear(metadata(html,'Release:')) ?? firstYear(metadata(html,'Last Air:')) ?? firstYear(rawTitle);
  return {
    id:{provider:'fourkhdhub',value:id}, title, media_type:isSeries?'series':'movie', year:releaseYear,
    description:desc ? textContent(desc).slice(0,5000) : null, tagline:classText(html,'movie-tagline'),
    imdb_rating:classText(html,'imdb-score'), director:metadata(html,'Director:'), stars:metadata(html,'Stars:'),
    prints:metadata(html,'Print:') ?? metadata(html,'Prints:'), audios:metadata(html,'Audios:'),
    poster_url:posterUrl, duration:null, genres, seasons, dubs:[],
  };
}

export function parseFourKHdHubReleases(html: string, base: URL, season: number, episode: number): Release[] {
  const selector = season > 0 ? 'episode-download-item' : 'download-item';
  const blocks = classBlocks(html, selector);
  const grouped = new Map<string, Release>();
  for (const block of blocks) {
    const filename = classText(block, season > 0 ? 'episode-file-title' : 'file-title') ?? '';
    if (!filename || /\.zip$/i.test(filename) || /complete season|season pack/i.test(filename)) continue;
    const ep = parseEpisode(filename);
    if (season > 0 && (ep?.season !== season || ep?.episode !== episode)) continue;
    const mirrors = (block.match(/<a\b[^>]*>[\s\S]*?<\/a>/gi) ?? []).flatMap(anchor => {
      const opening = anchor.match(/^<a\b[^>]*>/i)?.[0] ?? '';
      const href = attr(opening,'href');
      const url = href ? safeMirror(href,base) : null;
      if (!url) return [];
      const visible = textContent(anchor.replace(/^<a\b[^>]*>/i, '').replace(/<\/a>$/i, ''));
      const label = visible || attr(opening,'title') || attr(opening,'aria-label') || 'Source';
      const resolver = isResolverHost(new URL(url).hostname);
      return [{label:label.slice(0,120),resolver_url:url,headers:[] as [string,string][],direct_file:!resolver}];
    });
    if (!mirrors.length) continue;
    const key = filename.toLowerCase().replace(/[^a-z0-9]/g,'');
    const sizeCandidates = classBlocks(block, 'badge-size').concat(classBlocks(block, 'badge')).map((part) => textContent(part));
    const sizeText = sizeCandidates.find((candidate) => sizeBytes(candidate) !== null) || '';
    const existing = grouped.get(key);
    if (existing) {
      for (const mirror of mirrors) if (!existing.mirrors.some(m=>m.resolver_url===mirror.resolver_url)) existing.mirrors.push(mirror);
    } else {
      grouped.set(key,{provider:'fourkhdhub',filename,quality:quality(filename),codec:codec(filename),
        language:language(filename) ?? language(metadata(html,'Audios:') ?? ''),size_bytes:sizeBytes(sizeText),
        season:ep?.season ?? null,episode:ep?.episode ?? null,mirrors,resource_id:null});
    }
  }
  const score=(v:string|null)=>v==='2160p'?4:v==='1080p'?3:v==='720p'?2:v==='480p'?1:0;
  return [...grouped.values()].sort((a,b)=>score(b.quality)-score(a.quality)||(b.size_bytes??0)-(a.size_bytes??0)).slice(0,100);
}

export async function searchFourKHdHub(query: string, configuredBase?: string): Promise<CatalogItem[]> {
  const base = safeBaseUrl(configuredBase);
  const url = new URL(base);
  url.searchParams.set('s', query);
  const html = await fetchHtml(url);
  return parseCards(base, html);
}
