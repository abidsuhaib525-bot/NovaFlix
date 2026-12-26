import { validatePlaybackSource } from './playback-security';

const SESSION_KEY = 'session:v1';
const SEGMENT_CACHE_KEY = 'segments:index:v1';
const SEGMENT_CACHE_ENTRY_PREFIX = 'segment:v1:';
const SEGMENT_LOCKS_KEY = 'segment-locks:v1';
const SEGMENT_LOCK_TTL_MS = 25_000;
const MAX_CACHED_SEGMENTS = 10;
const MAX_CACHED_SEGMENT_BYTES = 4 * 1024 * 1024;
const MAX_SESSION_CACHE_BYTES = 8 * 1024 * 1024;
const IDLE_TTL_MS = 10 * 60 * 1000;
const MAX_SESSION_REQUEST_BYTES = 256 * 1024;
const MAX_HEADERS = 32;
const MAX_HEADER_VALUE_LENGTH = 4096;
const SUPPORTED_PROVIDERS = new Set([
  'moviebox', 'fourkhdhub', 'bdix_circleftp', 'bdix_dhakaflix', 'addons', 'dramachi',
]);
const ALLOWED_HEADERS = new Set([
  'user-agent', 'referer', 'origin', 'accept', 'accept-language',
  'x-client-token', 'x-tr-signature',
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

interface PlaybackStorageTransaction {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
}
interface PlaybackStorage extends PlaybackStorageTransaction {
  setAlarm(scheduledTime: number | Date): Promise<void>;
  deleteAlarm(): Promise<void>;
  transaction<T>(closure: (transaction: PlaybackStorageTransaction) => Promise<T>): Promise<T>;
}

interface PlaybackObjectState { storage: PlaybackStorage; }
interface PlaybackSessionEnv { PLAYBACK_ALLOWED_HOSTS?: string; }

interface CachedPlaybackSegment {
  url: string;
  content_type: string;
  size: number;
  accessed_at: number;
}

function segmentCacheEntryKey(url: string): string {
  return SEGMENT_CACHE_ENTRY_PREFIX + url;
}

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

async function readBoundedRequestText(request: Request, limit: number): Promise<{ text: string | null; tooLarge: boolean }> {
  const declared = request.headers.get('content-length');
  if (declared !== null) {
    const size = Number(declared);
    if (!Number.isSafeInteger(size) || size < 0) return { text: null, tooLarge: false };
    if (size > limit) {
      try { await request.body?.cancel(); } catch { /* best-effort cleanup */ }
      return { text: null, tooLarge: true };
    }
  }
  if (!request.body) return { text: '', tooLarge: false };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > limit) {
        try { await reader.cancel(); } catch { /* best-effort cleanup */ }
        return { text: null, tooLarge: true };
      }
      chunks.push(part.value);
    }
  } catch {
    try { await reader.cancel(); } catch { /* best-effort cleanup */ }
    return { text: null, tooLarge: false };
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return { text: new TextDecoder().decode(bytes), tooLarge: false };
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
    if (!/^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(name) || !ALLOWED_HEADERS.has(name)) return null;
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
 * Durable Object session storage primitive. Public route wiring is handled by
 * the Worker entrypoint; the separate registry object enforces the global
 * eight-session soft cap across these per-session objects.
 */
export class PlaybackSessionDurableObject {
  constructor(private readonly state: PlaybackObjectState, private readonly env: PlaybackSessionEnv) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/session' && request.method === 'POST') {
      const allowedHosts = (this.env.PLAYBACK_ALLOWED_HOSTS ?? '')
        .split(',').map((host) => host.trim().toLowerCase().replace(/\.$/, '')).filter(Boolean);
      if (allowedHosts.length === 0) return json(503, { error: 'Playback host allowlist is not configured.', kind: 'unavailable' });
      const boundedBody = await readBoundedRequestText(request, MAX_SESSION_REQUEST_BYTES);
      if (boundedBody.tooLarge) {
        return json(413, { error: 'Playback session request exceeds the 256 KiB limit.', kind: 'bad_request' });
      }
      if (boundedBody.text === null) {
        return json(400, { error: 'Request body could not be read.', kind: 'bad_request' });
      }
      let body: unknown;
      try { body = JSON.parse(boundedBody.text) as unknown; } catch {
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
    if (url.pathname === '/cache' && request.method === 'GET') {
      const session = await this.activeSession();
      if (!session) return json(404, { error: 'Playback session not found or expired.', kind: 'not_found' });
      const target = url.searchParams.get('url');
      if (!target || !this.isCacheableSegment(target, session)) {
        return json(400, { error: 'Only pinned-host DASH media segments can be cached.', kind: 'bad_request' });
      }
      const cached = await this.state.storage.transaction(async (transaction) => {
        const entries = await this.readSegmentCache(transaction);
        const entry = entries.find((item) => item.url === target);
        if (!entry) return null;
        const body = await transaction.get<ArrayBuffer>(segmentCacheEntryKey(target));
        if (!(body instanceof ArrayBuffer) || body.byteLength !== entry.size) {
          await transaction.put(SEGMENT_CACHE_KEY, entries.filter((item) => item.url !== target));
          await transaction.delete(segmentCacheEntryKey(target));
          return null;
        }
        entry.accessed_at = Date.now();
        await transaction.put(SEGMENT_CACHE_KEY, entries);
        return { body, content_type: entry.content_type };
      });
      if (!cached) return json(404, { error: 'Segment cache miss or incomplete entry.', kind: 'not_found' });
      return new Response(cached.body.slice(0), {
        status: 200,
        headers: {
          'content-type': cached.content_type,
          'content-length': String(cached.body.byteLength),
          'cache-control': 'private, max-age=30',
          'x-content-type-options': 'nosniff',
        },
      });
    }
    if (url.pathname === '/cache/claim' && request.method === 'POST') {
      const session = await this.activeSession();
      if (!session) return json(404, { error: 'Playback session not found or expired.', kind: 'not_found' });
      let body: unknown;
      try { body = await request.json(); } catch {
        return json(400, { error: 'Invalid segment cache claim.', kind: 'bad_request' });
      }
      if (!isRecord(body) || typeof body.url !== 'string' || typeof body.token !== 'string' ||
          body.token.length < 8 || body.token.length > 128 || !/^[a-zA-Z0-9-]+$/.test(body.token) ||
          !this.isCacheableSegment(body.url, session)) {
        return json(400, { error: 'Invalid segment cache claim.', kind: 'bad_request' });
      }
      const targetUrl = body.url;
      const claimToken = body.token;
      const claimed = await this.state.storage.transaction(async (transaction) => {
        const now = Date.now();
        const stored = await transaction.get<unknown>(SEGMENT_LOCKS_KEY);
        const locks: Record<string, unknown> = isRecord(stored) ? { ...stored } : {};
        for (const [key, value] of Object.entries(locks)) {
          if (!isRecord(value) || typeof value.expires_at !== 'number' || value.expires_at <= now) {
            delete locks[key];
          }
        }
        const current = locks[targetUrl];
        if (isRecord(current) && typeof current.expires_at === 'number' && current.expires_at > now) {
          await transaction.put(SEGMENT_LOCKS_KEY, locks);
          return false;
        }
        locks[targetUrl] = { token: claimToken, expires_at: now + SEGMENT_LOCK_TTL_MS };
        await transaction.put(SEGMENT_LOCKS_KEY, locks);
        return true;
      });
      return json(claimed ? 200 : 202, { claimed });
    }
    if (url.pathname === '/cache/release' && request.method === 'POST') {
      let body: unknown;
      try { body = await request.json(); } catch {
        return json(400, { error: 'Invalid segment cache release.', kind: 'bad_request' });
      }
      if (!isRecord(body) || typeof body.url !== 'string' || typeof body.token !== 'string') {
        return json(400, { error: 'Invalid segment cache release.', kind: 'bad_request' });
      }
      const targetUrl = body.url;
      const claimToken = body.token;
      const released = await this.state.storage.transaction(async (transaction) => {
        const stored = await transaction.get<unknown>(SEGMENT_LOCKS_KEY);
        if (!isRecord(stored)) return false;
        const locks = { ...stored };
        const current = locks[targetUrl];
        if (!isRecord(current) || current.token !== claimToken) return false;
        delete locks[targetUrl];
        await transaction.put(SEGMENT_LOCKS_KEY, locks);
        return true;
      });
      return json(200, { released });
    }
    if (url.pathname === '/cache' && request.method === 'POST') {
      const session = await this.activeSession();
      if (!session) return json(404, { error: 'Playback session not found or expired.', kind: 'not_found' });
      const target = request.headers.get('x-cache-url');
      const contentType = request.headers.get('content-type') || 'application/octet-stream';
      const declared = Number(request.headers.get('content-length') || '0');
      if (!target || !this.isCacheableSegment(target, session) ||
          !Number.isSafeInteger(declared) || declared <= 0 || declared > MAX_CACHED_SEGMENT_BYTES ||
          !request.body) {
        return json(400, { error: 'Segment does not meet the bounded cache policy.', kind: 'bad_request' });
      }
      const body = await request.arrayBuffer();
      if (body.byteLength !== declared || body.byteLength > MAX_CACHED_SEGMENT_BYTES) {
        return json(413, { error: 'Segment exceeds the cache entry size limit.', kind: 'bad_request' });
      }
      const record: CachedPlaybackSegment = {
        url: target,
        content_type: contentType.slice(0, 160),
        size: body.byteLength,
        accessed_at: Date.now(),
      };
      const cached = await this.state.storage.transaction(async (transaction) => {
        let entries = (await this.readSegmentCache(transaction)).filter((item) => item.url !== target);
        await transaction.delete(segmentCacheEntryKey(target));
        entries.push(record);
        let total = entries.reduce((sum, item) => sum + item.size, 0);
        entries.sort((a, b) => a.accessed_at - b.accessed_at);
        while (entries.length > MAX_CACHED_SEGMENTS || total > MAX_SESSION_CACHE_BYTES) {
          const removed = entries.shift();
          if (!removed) break;
          total -= removed.size;
          await transaction.delete(segmentCacheEntryKey(removed.url));
        }
        if (entries.some((item) => item.url === target)) {
          await transaction.put(segmentCacheEntryKey(target), body);
        }
        await transaction.put(SEGMENT_CACHE_KEY, entries);
        return entries.some((item) => item.url === target);
      });
      return json(200, { ok: true, cached });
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

  private async activeSession(): Promise<PlaybackSessionRecord | null> {
    const session = await this.state.storage.get<PlaybackSessionRecord>(SESSION_KEY);
    if (!session || Date.now() - session.last_activity_at >= IDLE_TTL_MS) {
      await this.expire();
      return null;
    }
    return session;
  }

  private isCacheableSegment(raw: string, session: PlaybackSessionRecord): boolean {
    try {
      const target = new URL(raw);
      return target.protocol === 'https:' && !target.username && !target.password && !target.port &&
        target.hostname.toLowerCase() === session.target_host && target.pathname.toLowerCase().endsWith('.m4s');
    } catch { return false; }
  }

  private async readSegmentCache(
    storage: Pick<PlaybackStorageTransaction, 'get'> = this.state.storage,
  ): Promise<CachedPlaybackSegment[]> {
    const stored = await storage.get<unknown>(SEGMENT_CACHE_KEY);
    if (!Array.isArray(stored)) return [];
    return stored.filter((item): item is CachedPlaybackSegment =>
      isRecord(item) && typeof item.url === 'string' && typeof item.content_type === 'string' &&
      typeof item.size === 'number' && Number.isSafeInteger(item.size) && item.size > 0 &&
      typeof item.accessed_at === 'number');
  }

  private async expire(): Promise<void> {
    const entries = await this.readSegmentCache();
    await this.state.storage.transaction(async (transaction) => {
      await transaction.delete(SESSION_KEY);
      await transaction.delete(SEGMENT_CACHE_KEY);
      for (const entry of entries) await transaction.delete(segmentCacheEntryKey(entry.url));
    });
    await this.state.storage.deleteAlarm();
  }
}


const REGISTRY_KEY = 'sessions:v1';
const MAX_ACTIVE_SESSIONS = 8;

interface RegistryEntry { session_id: string; last_activity_at: number; }
interface RegistryEnv { PLAYBACK_SESSIONS?: { idFromName(name: string): unknown; get(id: unknown): { fetch(input: Request | string, init?: RequestInit): Promise<Response> } }; }

interface RegistryTransaction {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
}
interface RegistryStorage extends PlaybackStorage {
  transaction<T>(closure: (transaction: RegistryTransaction) => Promise<T>): Promise<T>;
}
interface RegistryObjectState { storage: RegistryStorage; }

/**
 * Single-object coordinator for the Rust registry's eight-session soft cap.
 * All registrations and touches serialize through one Durable Object, so
 * concurrent session creation cannot independently exceed the limit.
 */
export class PlaybackSessionRegistryDurableObject {
  constructor(private readonly state: RegistryObjectState, private readonly env: RegistryEnv) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/register' && request.method === 'POST') {
      let body: unknown;
      try { body = await request.json(); } catch {
        return json(400, { error: 'Registry request must be valid JSON.', kind: 'bad_request' });
      }
      if (!isRecord(body) || typeof body.session_id !== 'string' || !/^[a-f0-9]{32}$/.test(body.session_id)) {
        return json(400, { error: 'A valid session_id is required.', kind: 'bad_request' });
      }
      const now = Date.now();
      const result = await this.state.storage.transaction(async (transaction) => {
        const entries = await this.readEntries(transaction);
        const expired = entries.filter((entry) => now - entry.last_activity_at >= IDLE_TTL_MS);
        const active = entries.filter((entry) => now - entry.last_activity_at < IDLE_TTL_MS && entry.session_id !== body.session_id);
        active.push({ session_id: body.session_id as string, last_activity_at: now });
        active.sort((a, b) => a.last_activity_at - b.last_activity_at);
        const evicted = active.splice(0, Math.max(0, active.length - MAX_ACTIVE_SESSIONS));
        await transaction.put(REGISTRY_KEY, active);
        return { active, expired, evicted };
      });
      await this.state.storage.setAlarm(Math.min(...result.active.map((entry) => entry.last_activity_at + IDLE_TTL_MS)));
      await this.deleteSessions([...result.expired, ...result.evicted].map((entry) => entry.session_id));
      return json(200, { ok: true, active_sessions: result.active.length, evicted: result.evicted.length });
    }
    if (url.pathname === '/touch' && request.method === 'POST') {
      let body: unknown;
      try { body = await request.json(); } catch {
        return json(400, { error: 'Registry request must be valid JSON.', kind: 'bad_request' });
      }
      if (!isRecord(body) || typeof body.session_id !== 'string' || !/^[a-f0-9]{32}$/.test(body.session_id)) {
        return json(400, { error: 'A valid session_id is required.', kind: 'bad_request' });
      }
      const now = Date.now();
      const result = await this.state.storage.transaction(async (transaction) => {
        const entries = await this.readEntries(transaction);
        const active = entries.filter((entry) => now - entry.last_activity_at < IDLE_TTL_MS);
        const found = active.find((entry) => entry.session_id === body.session_id);
        if (!found) {
          await transaction.put(REGISTRY_KEY, active);
          return { found: false, active };
        }
        found.last_activity_at = now;
        await transaction.put(REGISTRY_KEY, active);
        return { found: true, active };
      });
      if (!result.found) return json(404, { error: 'Playback session not found or expired.', kind: 'not_found' });
      await this.state.storage.setAlarm(Math.min(...result.active.map((entry) => entry.last_activity_at + IDLE_TTL_MS)));
      return json(200, { ok: true });
    }
    if (url.pathname === '/remove' && request.method === 'POST') {
      let body: unknown;
      try { body = await request.json(); } catch {
        return json(400, { error: 'Registry request must be valid JSON.', kind: 'bad_request' });
      }
      if (!isRecord(body) || typeof body.session_id !== 'string' || !/^[a-f0-9]{32}$/.test(body.session_id)) {
        return json(400, { error: 'A valid session_id is required.', kind: 'bad_request' });
      }
      await this.state.storage.transaction(async (transaction) => {
        const entries = (await this.readEntries(transaction)).filter((entry) => entry.session_id !== body.session_id);
        await transaction.put(REGISTRY_KEY, entries);
      });
      return json(200, { ok: true });
    }
    return json(404, { error: 'No such registry operation.', kind: 'not_found' });
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    const result = await this.state.storage.transaction(async (transaction) => {
      const entries = await this.readEntries(transaction);
      const expired = entries.filter((entry) => now - entry.last_activity_at >= IDLE_TTL_MS);
      const active = entries.filter((entry) => now - entry.last_activity_at < IDLE_TTL_MS);
      await transaction.put(REGISTRY_KEY, active);
      return { expired, active };
    });
    await this.deleteSessions(result.expired.map((entry) => entry.session_id));
    if (result.active.length > 0) {
      await this.state.storage.setAlarm(Math.min(...result.active.map((entry) => entry.last_activity_at + IDLE_TTL_MS)));
    } else {
      await this.state.storage.deleteAlarm();
    }
  }

  private async readEntries(storage: Pick<RegistryTransaction, 'get'> = this.state.storage): Promise<RegistryEntry[]> {
    const stored = await storage.get<unknown>(REGISTRY_KEY);
    if (!Array.isArray(stored)) return [];
    return stored.filter((entry): entry is RegistryEntry => isRecord(entry) &&
      typeof entry.session_id === 'string' && /^[a-f0-9]{32}$/.test(entry.session_id) &&
      typeof entry.last_activity_at === 'number' && Number.isFinite(entry.last_activity_at));
  }

  private async deleteSessions(ids: string[]): Promise<void> {
    if (!this.env.PLAYBACK_SESSIONS) return;
    await Promise.all(ids.map(async (id) => {
      try {
        const stub = this.env.PLAYBACK_SESSIONS!.get(this.env.PLAYBACK_SESSIONS!.idFromName(id));
        await stub.fetch('https://playback-session.internal/session', { method: 'DELETE' });
      } catch { /* the session's own idle alarm remains a cleanup backstop */ }
    }));
  }
}
