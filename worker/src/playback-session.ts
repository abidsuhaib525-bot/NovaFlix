import { validatePlaybackSource } from './playback-security';

const SESSION_KEY = 'session:v1';
const IDLE_TTL_MS = 10 * 60 * 1000;
const MAX_HEADERS = 32;
const MAX_HEADER_VALUE_LENGTH = 4096;
const SUPPORTED_PROVIDERS = new Set([
  'moviebox', 'fourkhdhub', 'bdix_circleftp', 'bdix_dhakaflix', 'addons', 'dramachi',
]);
const BLOCKED_HEADERS = new Set([
  'cookie', 'host', 'connection', 'content-length', 'transfer-encoding',
  'cf-connecting-ip', 'x-forwarded-for', 'x-real-ip',
]);

export interface PlaybackSubtitleRecord {
  url: string;
  lang: string;
  label: string;
}

export interface PlaybackSessionRecord {
  provider: string;
  source_url: string;
  subtitle: string | null;
  target_host: string;
  headers: Array<[string, string]>;
  subtitle_urls: string[];
  subtitles: PlaybackSubtitleRecord[];
  source_label: string;
  max_height: number | null;
  created_at: number;
  last_activity_at: number;
}

interface PlaybackStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  setAlarm(scheduledTime: number | Date): Promise<void>;
  deleteAlarm(): Promise<void>;
}

interface PlaybackObjectState { storage: PlaybackStorage; }
interface PlaybackSessionEnv { PLAYBACK_ALLOWED_HOSTS?: string; }

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeHeaders(value: unknown): Array<[string, string]> | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_HEADERS) return null;
  const result: Array<[string, string]> = [];
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length !== 2) return null;
    const [rawName, rawValue] = entry;
    if (typeof rawName !== 'string' || typeof rawValue !== 'string') return null;
    const name = rawName.trim().toLowerCase();
    if (!/^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(name) || BLOCKED_HEADERS.has(name)) return null;
    if (!rawValue || rawValue.length > MAX_HEADER_VALUE_LENGTH || /[\r\n\0]/.test(rawValue)) return null;
    result.push([name, rawValue]);
  }
  return result;
}

function canonicalPlaybackProvider(value: string): string | null {
  switch (value.trim().toLowerCase()) {
    case 'moviebox': case 'movie_box': return 'moviebox';
    case '4khdhub': case 'fourkhdhub': case 'four_k_hd_hub': return 'fourkhdhub';
    case 'bdix_circleftp': case 'bdix_circle_ftp': return 'bdix_circleftp';
    case 'bdix_dhakaflix': case 'bdix_dhaka_flix': return 'bdix_dhakaflix';
    case 'addons': case 'addon': return 'addons';
    case 'dramachi': return 'dramachi';
    default: return null;
  }
}

function providerLabel(provider: string): string {
  switch (provider) {
    case 'moviebox': return 'MovieBox';
    case 'fourkhdhub': return '4KHDHub';
    case 'bdix_circleftp': return 'CircleFTP (BDIX)';
    case 'bdix_dhakaflix': return 'DhakaFlix (BDIX)';
    case 'addons': return 'Addons';
    case 'dramachi': return 'Dramachi';
    default: return 'Direct';
  }
}

function parseSessionInput(value: unknown, allowedHosts: string[], now: number): PlaybackSessionRecord | null {
  if (!isRecord(value) || typeof value.provider !== 'string' || !value.provider.trim() ||
      typeof value.url !== 'string') return null;
  const provider = canonicalPlaybackProvider(value.provider);
  if (!provider || !SUPPORTED_PROVIDERS.has(provider)) return null;
  const source = validatePlaybackSource(value.url, allowedHosts.join(','));
  if (!source) return null;
  const sourceUrl = new URL(source);
  const rawSubtitles = value.subtitles === undefined ? [] : value.subtitles;
  if (!Array.isArray(rawSubtitles) || rawSubtitles.length > 16) return null;
  const subtitleUrls: string[] = [];
  const subtitles: PlaybackSubtitleRecord[] = [];
  let legacySubtitle: string | null = null;
  for (const item of rawSubtitles) {
    if (!isRecord(item) || typeof item.url !== 'string') return null;
    const subtitle = validatePlaybackSource(item.url, allowedHosts.join(','));
    if (!subtitle) return null;
    const lang = item.lang === undefined ? '' : item.lang;
    const label = item.label === undefined ? '' : item.label;
    if (typeof lang !== 'string' || lang.length > 32 ||
        typeof label !== 'string' || label.length > 120) return null;
    if (!subtitleUrls.includes(subtitle)) subtitleUrls.push(subtitle);
    subtitles.push({ url: subtitle, lang, label });
  }
  if (value.subtitle !== undefined && value.subtitle !== null) {
    if (typeof value.subtitle !== 'string') return null;
    const subtitle = validatePlaybackSource(value.subtitle, allowedHosts.join(','));
    if (!subtitle) return null;
    legacySubtitle = subtitle;
    if (!subtitleUrls.includes(subtitle)) subtitleUrls.push(subtitle);
  }
  // `subtitle` is a legacy single-track field in addition to `subtitles`.
  // Enforce the limit after merging both inputs, not just on the array alone.
  if (subtitleUrls.length > 16) return null;
  const headers = normalizeHeaders(value.headers);
  if (!headers) return null;
  if (value.source_label !== undefined &&
      (typeof value.source_label !== 'string' || value.source_label.length > 160)) return null;
  if (value.max_height !== undefined && value.max_height !== null &&
      (!Number.isInteger(value.max_height) || Number(value.max_height) < 0 || Number(value.max_height) > 8640)) return null;
  return {
    provider,
    source_url: source,
    subtitle: legacySubtitle,
    target_host: sourceUrl.hostname.toLowerCase().replace(/\.$/, ''),
    headers,
    subtitle_urls: subtitleUrls,
    subtitles,
    source_label: typeof value.source_label === 'string' ? value.source_label : providerLabel(provider),
    max_height: typeof value.max_height === 'number' && value.max_height > 0 ? value.max_height : null,
    created_at: now,
    last_activity_at: now,
  };
}

/**
 * Durable Object session storage primitive. It is intentionally not bound to
 * an HTTP route yet: session creation and proxy handlers remain 501 until the
 * complete upstream fetch/rewrite path is implemented and reviewed.
 */
export class PlaybackSessionDurableObject {
  constructor(private readonly state: PlaybackObjectState, private readonly env: PlaybackSessionEnv) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/session' && request.method === 'POST') {
      const allowedHosts = (this.env.PLAYBACK_ALLOWED_HOSTS ?? '')
        .split(',').map((host) => host.trim().toLowerCase().replace(/\.$/, '')).filter(Boolean);
      if (allowedHosts.length === 0) return json(503, { error: 'Playback host allowlist is not configured.', kind: 'unavailable' });
      let body: unknown;
      try { body = await request.json(); } catch {
        return json(400, { error: 'Request body must be valid JSON.', kind: 'bad_request' });
      }
      const now = Date.now();
      const session = parseSessionInput(body, allowedHosts, now);
      if (!session) return json(400, { error: 'Playback session request is invalid or contains an unapproved URL.', kind: 'bad_request' });
      await this.state.storage.put(SESSION_KEY, session);
      await this.state.storage.setAlarm(now + IDLE_TTL_MS);
      return json(201, { session });
    }
    if (url.pathname === '/session' && request.method === 'GET') {
      const session = await this.state.storage.get<PlaybackSessionRecord>(SESSION_KEY);
      if (!session || Date.now() - session.last_activity_at >= IDLE_TTL_MS) {
        await this.expire();
        return json(404, { error: 'Playback session was not found or has expired.', kind: 'not_found' });
      }
      const updated = { ...session, last_activity_at: Date.now() };
      await this.state.storage.put(SESSION_KEY, updated);
      await this.state.storage.setAlarm(updated.last_activity_at + IDLE_TTL_MS);
      return json(200, { session: updated });
    }
    if (url.pathname === '/session' && request.method === 'DELETE') {
      await this.expire();
      return json(200, { ok: true });
    }
    return json(404, { error: 'No such session operation.', kind: 'not_found' });
  }

  async alarm(): Promise<void> {
    const session = await this.state.storage.get<PlaybackSessionRecord>(SESSION_KEY);
    if (!session) return;
    const expiresAt = session.last_activity_at + IDLE_TTL_MS;
    if (Date.now() >= expiresAt) {
      await this.expire();
    } else {
      await this.state.storage.setAlarm(expiresAt);
    }
  }

  private async expire(): Promise<void> {
    await this.state.storage.delete(SESSION_KEY);
    await this.state.storage.deleteAlarm();
  }
}
