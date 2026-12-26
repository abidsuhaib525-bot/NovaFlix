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
  const host = url.hostname.toLowerCase().replace(/\\.$/, '');
  const ipLiteral = host.includes(':') || /^\\d{1,3}(?:\\.\\d{1,3}){3}$/.test(host);
  if (url.protocol !== 'https:' || !host || ipLiteral || url.username || url.password ||
      (url.port && url.port !== '443') || url.search || url.hash ||
      host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') ||
      host.endsWith('.internal') || host.endsWith('.home.arpa')) {
    throw new Error('4KHDHub base URL must be a public HTTPS origin');
  }
  url.pathname = url.pathname.endsWith('/') ? url.pathname : url.pathname + '/';
  return url;
}

function decodeHtml(value: string): string {
  return value
    .replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&#(\\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([\\da-f]+);/gi, (_, n: string) => String.fromCodePoint(parseInt(n, 16)));
}

function textContent(html: string): string {
  return decodeHtml(html.replace(/<script\\b[^>]*>[\\s\\S]*?<\\/script>/gi, ' ')
    .replace(/<style\\b[^>]*>[\\s\\S]*?<\\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ').replace(/\\s+/g, ' ')).trim();
}

function attr(tag: string, name: string): string | null {
  const match = tag.match(new RegExp('(?:^|\\\\s)' + name + '\\\\s*=\\\\s*(?:"([^"]*)"|\\'([^\\']*)\\'|([^\\\\s>]+))', 'i'));
  return match ? decodeHtml(match[1] ?? match[2] ?? match[3] ?? '') : null;
}

function yearFrom(text: string): string | null {
  return text.match(/(?:^|\\D)((?:19|20)\\d{2})(?:\\D|$)/)?.[1] ?? null;
}

function seasonCount(text: string): number | null {
  const match = text.match(/(\\d+)\\s+seasons?/i);
  return match ? Number(match[1]) : null;
}

function parseCards(base: URL, html: string): CatalogItem[] {
  const results: CatalogItem[] = [];
  const seen = new Set<string>();
  const cards = html.match(/<a\\b(?=[^>]*\\bclass\\s*=\\s*["'][^"']*\\bmovie-card\\b)[^>]*>[\\s\\S]*?<\\/a>/gi) ?? [];
  for (const card of cards) {
    const opening = card.match(/^<a\\b[^>]*>/i)?.[0] ?? '';
    const href = attr(opening, 'href');
    if (!href) continue;
    let url: URL;
    try { url = new URL(href, base); } catch { continue; }
    if (url.origin !== base.origin || !url.pathname.startsWith('/')) continue;
    const titleHtml = card.match(/<[^>]*class=["'][^"']*\\bmovie-card-title\\b[^"']*["'][^>]*>([\\s\\S]*?)<\\/[^>]+>/i)?.[1] ?? '';
    const title = textContent(titleHtml);
    if (!title || title.length > 300 || seen.has(url.pathname)) continue;
    const metaHtml = card.match(/<[^>]*class=["'][^"']*\\bmovie-card-meta\\b[^"']*["'][^>]*>([\\s\\S]*?)<\\/[^>]+>/i)?.[1] ?? '';
    const meta = textContent(metaHtml);
    const imageTag = card.match(/<img\\b[^>]*>/i)?.[0] ?? '';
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

export async function searchFourKHdHub(query: string, configuredBase?: string): Promise<CatalogItem[]> {
  const base = safeBaseUrl(configuredBase);
  const url = new URL(base);
  url.searchParams.set('s', query);
  const response = await fetch(url, {
    headers: { accept: 'text/html,application/xhtml+xml', 'user-agent': 'Mozilla/5.0 NovaFlix/1.0' },
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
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
  if (!response.body) return [];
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
  return parseCards(base, new TextDecoder().decode(bytes));
}
