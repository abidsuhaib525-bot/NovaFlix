export interface MovieBoxCatalogItem {
  id: { provider: 'moviebox'; value: string };
  title: string;
  media_type: 'movie' | 'series';
  year: string | null;
  poster_url: string | null;
  season_count: number | null;
}
export interface MovieBoxEpisode { season: number; number: number; title: null; overview: null }
export interface MovieBoxSeason { number: number; episodes: MovieBoxEpisode[] }
export interface MovieBoxDetails {
  id: { provider: 'moviebox'; value: string }; title: string; media_type: 'movie' | 'series';
  year: string | null; description: string | null; tagline: string | null; imdb_rating: string | null;
  director: string | null; stars: string | null; prints: string | null; audios: string | null;
  poster_url: string | null; duration: string | null; genres: string[]; seasons: MovieBoxSeason[];
  dubs: { subject_id: string; language: string; label: string }[];
}
export interface MovieBoxRelease {
  provider: 'moviebox'; filename: string; quality: string | null; codec: string | null;
  language: string | null; size_bytes: number | null; season: number | null; episode: number | null;
  mirrors: { label: string; resolver_url: string; headers: [string, string][]; direct_file: boolean }[];
  resource_id: string | null;
}
export interface MovieBoxSubtitle { name: string; url: string }

type JsonRecord = Record<string, unknown>;
const record = (value: unknown): JsonRecord | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : null;
const arr = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const str = (value: unknown): string | null => typeof value === 'string' ? value : null;
const idString = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value :
  typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : null;
const numberValue = (value: unknown): number | null => {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
};
const first = (...values: unknown[]): unknown => values.find(v => v !== undefined && v !== null);
const objectAt = (value: unknown, key: string): JsonRecord | null => record(record(value)?.[key]);
const textAt = (value: unknown, ...keys: string[]): string | null => {
  const obj = record(value);
  for (const key of keys) { const v = str(obj?.[key]); if (v !== null) return v; }
  return null;
};
function yearFrom(value: unknown): string | null {
  const text = str(value);
  return text?.match(/(?:19|20)\d{2}/)?.[0] ?? null;
}
function safeHttpUrl(value: unknown): string | null {
  const raw = str(value);
  if (!raw || raw.length > 4096) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || !url.hostname || url.username || url.password ||
        url.hostname === 'localhost' || url.hostname.endsWith('.local') ||
        url.hostname.endsWith('.internal') || url.hostname.endsWith('.test') ||
        url.hostname.endsWith('.example') || url.hostname.endsWith('.invalid')) return null;
    return url.toString();
  } catch { return null; }
}
function subjectFrom(value: unknown): JsonRecord | null {
  const root = record(value);
  return objectAt(objectAt(root, 'data'), 'subject') ?? objectAt(root, 'subject') ?? root;
}

export function movieBoxSubjectToCatalog(value: unknown): MovieBoxCatalogItem | null {
  const subject = record(value);
  if (!subject) return null;
  const id = idString(first(subject.subjectId, subject.id));
  if (!id) return null;
  const stype = numberValue(first(subject.subjectType, subject.stype)) ?? 1;
  const poster = first(textAt(subject.cover, 'url'), subject.coverUrl, subject.poster, subject.pic);
  return {
    id: { provider: 'moviebox', value: id },
    title: textAt(subject, 'title', 'name') ?? 'Unknown',
    media_type: stype === 2 ? 'series' : 'movie',
    year: yearFrom(first(subject.releaseDate, subject.year, subject.releaseInfo)),
    poster_url: safeHttpUrl(poster),
    season_count: numberValue(subject.season),
  };
}

export function movieBoxSearchToCatalog(payload: unknown): MovieBoxCatalogItem[] {
  const root = record(payload);
  const data = record(root?.data);
  const results = arr(first(data?.results, root?.results));
  const output: MovieBoxCatalogItem[] = [];
  const seen = new Set<string>();
  const add = (value: unknown) => {
    const item = movieBoxSubjectToCatalog(value);
    if (item && !seen.has(item.id.value)) { seen.add(item.id.value); output.push(item); }
  };
  for (const result of results) {
    const subjects = record(result);
    if (Array.isArray(subjects?.subjects)) arr(subjects?.subjects).forEach(add);
    else add(result);
  }
  if (!output.length) arr(first(data?.list, root?.list)).forEach(add);
  return output.slice(0, 100);
}

export function movieBoxDetailsToMediaDetails(payload: unknown): MovieBoxDetails | null {
  const subject = subjectFrom(payload);
  if (!subject) return null;
  const id = idString(first(subject.subjectId, subject.id));
  if (!id) return null;
  const stype = numberValue(first(subject.subjectType, subject.stype)) ?? 1;
  const rawRating = first(subject.imdbRatingValue, subject.rating);
  const rating = typeof rawRating === 'number' && Number.isFinite(rawRating)
    ? rawRating.toFixed(1) : str(rawRating);
  const rawDuration = subject.duration;
  const duration = typeof rawDuration === 'number' && rawDuration > 0
    ? `${Math.floor(rawDuration / 60)}m`
    : typeof rawDuration === 'string' && rawDuration.trim() && rawDuration !== '0m' && rawDuration !== '0'
      ? rawDuration.trim() : null;
  const seasonsRoot = record(subject.seasons);
  const seasonsInput = arr(first(seasonsRoot?.seasons, subject.seasons));
  const seasons: MovieBoxSeason[] = seasonsInput.slice(0, 100).flatMap(value => {
    const season = record(value);
    if (!season) return [];
    const number = numberValue(season.se) ?? 1;
    const episodeValues = Array.isArray(season.episodeNumbers)
      ? arr(season.episodeNumbers).map(numberValue).filter((n): n is number => n !== null)
      : Array.from({ length: Math.min(numberValue(season.maxEp) ?? 0, 500) }, (_, i) => i + 1);
    return [{ number, episodes: [...new Set(episodeValues)].sort((a,b)=>a-b).map(n=>({season:number,number:n,title:null,overview:null})) }];
  });
  const dubs = arr(subject.dubs).slice(0, 50).flatMap(value => {
    const dub = record(value);
    if (!dub) return [];
    const subjectId = idString(first(dub.subjectId, dub.id)) ?? '';
    const language = textAt(dub, 'lanName', 'language', 'lang') ?? 'Unknown';
    const label = textAt(dub, 'title', 'name', 'lanName') ?? language;
    return [{ subject_id: subjectId, language, label }];
  });
  const poster = first(objectAt(subject.cover, 'url')?.url, subject.coverUrl);
  const genres = arr(first(subject.genre, subject.genres)).filter((v): v is string => typeof v === 'string').slice(0, 50);
  return {
    id:{provider:'moviebox',value:id}, title:textAt(subject,'title') ?? 'Unknown',
    media_type:stype === 2 ? 'series' : 'movie', year:yearFrom(first(subject.releaseDate,subject.year)),
    description:textAt(subject,'description','intro'), tagline:textAt(subject,'tagline'), imdb_rating:rating,
    director:textAt(subject,'director'), stars:textAt(subject,'stars'), prints:textAt(subject,'prints'),
    audios:textAt(subject,'audios'), poster_url:safeHttpUrl(poster), duration, genres, seasons, dubs,
  };
}

export function movieBoxResourceToRelease(value: unknown): MovieBoxRelease | null {
  const item = record(value);
  if (!item) return null;
  const rawLink = str(first(item.resourceLink,item.url));
  const link = safeHttpUrl(rawLink);
  if (!link || /(?:1c7de0bd3393702d9191801f15f88f8d|9a0461bc39da389663bf3dbb17091d3f|b164fbfb4347792950bdfbfb563d39d9|\/notice\.mp4)/i.test(link)) return null;
  const filename = textAt(item,'fileName','title') ?? 'Unknown Release';
  const qualityValue = first(item.resolution);
  const quality = typeof qualityValue === 'number' && Number.isFinite(qualityValue)
    ? `${qualityValue}p` : str(qualityValue);
  const adaptive = /(?:\.mpd(?:$|\?)|\/index\.mpd|\.m3u8(?:$|\?)|\/hls\/|\/dash\/)/i.test(link);
  const size = numberValue(item.size);
  return {
    provider:'moviebox', filename, quality, codec:textAt(item,'codecName','codec'),
    language:textAt(item,'language','lanName'), size_bytes:size,
    season:numberValue(item.se), episode:numberValue(item.ep),
    mirrors:[{label:textAt(item,'uploadBy','source') ?? 'Direct',resolver_url:link,headers:[],direct_file:!adaptive}],
    resource_id:idString(first(item.resourceId,item.id)),
  };
}

export function movieBoxResourcesToReleases(payload: unknown): MovieBoxRelease[] {
  const root = record(payload);
  const items = arr(first(record(root?.data)?.list,root?.list,Array.isArray(payload)?payload:undefined));
  const seen = new Set<string>();
  return items.flatMap(item => {
    const release = movieBoxResourceToRelease(item);
    if (!release) return [];
    const key = release.resource_id ?? release.mirrors[0]?.resolver_url ?? release.filename;
    if (seen.has(key)) return [];
    seen.add(key);
    return [release];
  }).slice(0,100);
}

export function movieBoxCaptionsToOptions(payload: unknown): MovieBoxSubtitle[] {
  const root = record(payload);
  const captions = arr(first(root?.extCaptions,record(root?.data)?.extCaptions));
  const seen = new Set<string>();
  return captions.flatMap(value => {
    const caption = record(value);
    const rawUrl = str(caption?.url);
    const url = safeHttpUrl(rawUrl);
    if (!url || url.includes('aa348f2541d13ffe') || seen.has(url)) return [];
    const size = numberValue(caption?.size) ?? 0;
    if (size > 0 && size <= 50) return [];
    const name = textAt(caption,'lanName','lan') ?? 'Unknown';
    if (name.toLowerCase() === 'in' && (size === 0 || size <= 100)) return [];
    seen.add(url);
    return [{name,url}];
  }).slice(0,100);
}
