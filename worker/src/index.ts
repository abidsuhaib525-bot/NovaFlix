import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import { isAccessEmailAllowed, verifyCloudflareAccessJwt } from './access';
import { handlePlaybackProxyRequest } from './playback-handler';
import { proxyMediaWorkerRequest } from './media-worker';
import { fetchFourKHdHubPage, parseFourKHdHubDetails, parseFourKHdHubReleases, searchFourKHdHub } from './fourkhdhub';
import type { PlaybackSessionRecord } from './playback-session';

type StoredValue = string | ArrayBuffer;

interface KVNamespaceLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: StoredValue, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

interface D1Result<T> { results: T[]; success: boolean; }
interface D1Statement {
  bind(...values: unknown[]): D1Statement;
  first<T>(): Promise<T | null>;
  all<T>(): Promise<D1Result<T>>;
  run(): Promise<unknown>;
}
interface D1DatabaseLike { prepare(query: string): D1Statement; }

interface DurableObjectStubLike {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
}
interface DurableObjectNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): DurableObjectStubLike;
}

interface Env {
  PLAYBACK_SESSIONS?: DurableObjectNamespaceLike;
  PLAYBACK_SESSION_REGISTRY?: DurableObjectNamespaceLike;
  PLAYBACK_ALLOWED_HOSTS?: string;
  ASSETS?: { fetch(request: Request): Promise<Response> };
  NOVAFLIX_DB?: D1DatabaseLike;
  NOVAFLIX_KV?: KVNamespaceLike;
  MEDIA_WORKER_URL?: string;
  MEDIA_WORKER_TOKEN?: string;
  APP_ORIGIN?: string;
  DRAMACHI_API_URL?: string;
  FOURKHDHUB_BASE_URL?: string;
  DRAMACHI_AUTHORIZED?: string;
  TV_ALLOWED_HOSTS?: string;
  TV_STREAM_ALLOWED_HOSTS?: string;
  TV_SESSION_SECRET?: string;
  CF_ACCESS_ISSUER?: string;
  CF_ACCESS_AUD?: string;
  CF_ACCESS_ALLOWED_EMAILS?: string;
  APP_ENV?: string;
  ACCESS_AUTH_DISABLED?: string;
}

type Variables = { requestId: string };
const app = new Hono<{ Bindings: Env; Variables: Variables }>();

const jsonError = (status: 400 | 401 | 403 | 404 | 413 | 500 | 501 | 502 | 503, kind: string, error: string) =>
  new Response(JSON.stringify({ error, kind }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });

const ack = () => ({ ok: true as const });

function requireStore(env: Env): KVNamespaceLike {
  if (!env.NOVAFLIX_KV) throw new Error('NOVAFLIX_KV binding is not configured');
  return env.NOVAFLIX_KV;
}

async function listD1<T>(db: D1DatabaseLike, collection: string): Promise<T[]> {
  const result = await db.prepare(
    'SELECT payload_json FROM library_items WHERE collection = ? AND enabled = 1 ORDER BY sort_time DESC'
  ).bind(collection).all<{ payload_json: string }>();
  return result.results.map((row) => JSON.parse(row.payload_json) as T);
}

function canonicalHistoryProvider(value: unknown): string {
  const provider = String(value ?? '').trim().toLowerCase();
  switch (provider) {
    case 'moviebox': return 'moviebox';
    case '4khdhub': case 'fourkhdhub': return 'fourkhdhub';
    case 'bdix_circleftp': case 'circleftp (bdix)': return 'bdix_circleftp';
    case 'bdix_dhakaflix': case 'dhakaflix (bdix)': return 'bdix_dhakaflix';
    case 'addons': case 'addon': return 'addons';
    case 'dramachi': return 'dramachi';
    default: return provider;
  }
}

function historyProviderAliases(value: unknown): string[] {
  const provider = canonicalHistoryProvider(value);
  switch (provider) {
    case 'moviebox': return ['moviebox'];
    case 'fourkhdhub': return ['fourkhdhub', '4khdhub'];
    case 'bdix_circleftp': return ['bdix_circleftp', 'circleftp (bdix)'];
    case 'bdix_dhakaflix': return ['bdix_dhakaflix', 'dhakaflix (bdix)'];
    case 'addons': return ['addons', 'addon'];
    case 'dramachi': return ['dramachi'];
    default: return [provider];
  }
}

function mergeHistoryRows(rows: Record<string, unknown>[], input: Record<string, unknown>): Record<string, unknown>[] {
  const provider = canonicalHistoryProvider(input.provider);
  const subjectId = String(input.subject_id ?? '');
  const stype = Number(input.stype ?? (Number(input.season ?? 0) > 0 || Number(input.episode ?? 0) > 0 ? 2 : 1));
  const existing = rows.find((item) => canonicalHistoryProvider(item.provider) === provider &&
    item.subject_id === subjectId && Number(item.stype ?? 1) === stype);
  const row: Record<string, unknown> = { ...input, provider, stype };
  if (existing) {
    if (row.cover_url == null && existing.cover_url != null) row.cover_url = existing.cover_url;
    const sameEpisode = Number(existing.season ?? 0) === Number(row.season ?? 0) &&
      Number(existing.episode ?? 0) === Number(row.episode ?? 0);
    const oldTimestamp = Number(existing.timestamp ?? 0);
    const newTimestamp = Number(row.timestamp ?? Math.floor(Date.now() / 1000));
    if (sameEpisode && Number(existing.progress_seconds ?? 0) >= Number(row.progress_seconds ?? 0) &&
        (oldTimestamp >= newTimestamp || newTimestamp - oldTimestamp < 60)) return rows;
  }
  const next = [row, ...rows.filter((item) => !(canonicalHistoryProvider(item.provider) === provider &&
    item.subject_id === subjectId && Number(item.stype ?? 1) === stype))];
  return next.sort((a, b) => Number(b.timestamp ?? 0) - Number(a.timestamp ?? 0)).slice(0, 100);
}

async function upsertD1History(db: D1DatabaseLike, input: Record<string, unknown>): Promise<void> {
  const provider = canonicalHistoryProvider(input.provider);
  const subjectId = String(input.subject_id ?? '');
  const stype = Number(input.stype ?? (Number(input.season ?? 0) > 0 || Number(input.episode ?? 0) > 0 ? 2 : 1));
  // Rust HistoryManager stores one latest-progress row per show, not one row per episode.
  const key = JSON.stringify([provider, subjectId, stype]);
  const existing = await db.prepare(
    "SELECT payload_json FROM library_items WHERE collection = 'history' AND item_key = ?"
  ).bind(key).first<{ payload_json: string }>();
  let row: Record<string, unknown> = { ...input, provider, stype };
  if (existing?.payload_json) {
    let previous: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = JSON.parse(existing.payload_json);
      if (isRecord(parsed)) previous = parsed;
    } catch { /* Replace corrupt legacy payloads with the new valid item. */ }
    if (previous) {
      if (row.cover_url == null && previous.cover_url != null) row.cover_url = previous.cover_url;
      const sameEpisode = Number(previous.season ?? 0) === Number(row.season ?? 0) &&
        Number(previous.episode ?? 0) === Number(row.episode ?? 0);
      const oldProgress = Number(previous.progress_seconds ?? 0);
      const newProgress = Number(row.progress_seconds ?? 0);
      const oldTimestamp = Number(previous.timestamp ?? 0);
      const newTimestamp = Number(row.timestamp ?? Math.floor(Date.now() / 1000));
      if (sameEpisode && oldProgress >= newProgress &&
          (oldTimestamp >= newTimestamp || newTimestamp - oldTimestamp < 60)) return;
    }
  }
  const timestamp = Number(row.timestamp ?? Math.floor(Date.now() / 1000));
  row.timestamp = timestamp;
  await db.prepare(`INSERT INTO library_items
    (collection, item_key, provider, subject_id, sort_time, enabled, payload_json)
    VALUES ('history', ?, ?, ?, ?, 1, ?)
    ON CONFLICT(collection, item_key) DO UPDATE SET
      provider = excluded.provider, subject_id = excluded.subject_id,
      sort_time = excluded.sort_time, enabled = 1, payload_json = excluded.payload_json`)
    .bind(key, provider, subjectId, timestamp, JSON.stringify(row)).run();
  // Match Rust HistoryManager's 100-entry cap, retaining the newest titles.
  await db.prepare(`DELETE FROM library_items
    WHERE collection = 'history' AND item_key NOT IN (
      SELECT item_key FROM library_items WHERE collection = 'history'
      ORDER BY sort_time DESC LIMIT 100
    )`).run();
}

async function toggleD1Favorite(db: D1DatabaseLike, row: Record<string, unknown>): Promise<boolean> {
  const provider = String(row.provider);
  const subjectId = String(row.subject_id);
  const key = JSON.stringify([provider, subjectId, Number(row.stype ?? 1)]);
  const result = await db.prepare(`INSERT INTO library_items
    (collection, item_key, provider, subject_id, sort_time, enabled, payload_json)
    VALUES ('favorites', ?, ?, ?, ?, 1, ?)
    ON CONFLICT(collection, item_key) DO UPDATE SET
      enabled = 1 - library_items.enabled,
      sort_time = excluded.sort_time,
      payload_json = excluded.payload_json
    RETURNING enabled`)
    .bind(key, provider, subjectId, Number(row.added_at ?? Math.floor(Date.now() / 1000)), JSON.stringify(row))
    .first<{ enabled: number }>();
  if (!result) throw new Error('D1 did not return the favourite toggle result');
  return result.enabled === 1;
}

async function clearD1Collection(db: D1DatabaseLike, collection: string): Promise<void> {
  await db.prepare('DELETE FROM library_items WHERE collection = ?').bind(collection).run();
}

function storageConfigured(env: Env): boolean {
  return Boolean(env.NOVAFLIX_DB || env.NOVAFLIX_KV);
}

interface TvSettings { playlists: string[]; show_logos: boolean; }

async function readTvSettings(env: Env): Promise<TvSettings> {
  let raw: string | null = null;
  if (env.NOVAFLIX_DB) {
    const row = await env.NOVAFLIX_DB.prepare("SELECT payload_json FROM app_settings WHERE setting_key = 'tv'").first<{ payload_json: string }>();
    raw = row?.payload_json ?? null;
  } else {
    raw = await requireStore(env).get('tv:v1');
  }
  if (!raw) return { playlists: [], show_logos: false };
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) throw new Error('Stored TV settings are invalid');
  const playlists = Array.isArray(parsed.playlists)
    ? parsed.playlists.filter((item): item is string => typeof item === 'string')
    : [];
  return { playlists, show_logos: parsed.show_logos === true };
}

async function writeTvSettings(env: Env, settings: TvSettings): Promise<void> {
  const serialized = JSON.stringify(settings);
  if (env.NOVAFLIX_DB) {
    await env.NOVAFLIX_DB.prepare("INSERT INTO app_settings (setting_key, payload_json) VALUES ('tv', ?) ON CONFLICT(setting_key) DO UPDATE SET payload_json = excluded.payload_json").bind(serialized).run();
  } else {
    await requireStore(env).put('tv:v1', serialized);
  }
}

interface InstalledAddon {
  manifest_url: string;
  name: string;
  version: string | null;
  description: string | null;
  enabled: boolean;
  provides_catalog: boolean;
  provides_meta: boolean;
  provides_stream: boolean;
  id_prefixes: string[];
  types: string[];
}

function normalizeAddonManifestUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 2048) return null;
  let candidate = raw.trim();
  if (candidate.toLowerCase().startsWith('stremio://')) candidate = 'https://' + candidate.slice('stremio://'.length);
  else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) candidate = 'https://' + candidate;
  try {
    const url = new URL(candidate);
    const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
    const ipLiteral = hostname.includes(':') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname);
    if (url.protocol !== 'https:' || !hostname || url.username || url.password || ipLiteral ||
        (url.port && url.port !== '443') || url.hash ||
        hostname === 'localhost' || hostname.endsWith('.localhost') ||
        hostname.endsWith('.local') || hostname.endsWith('.internal') ||
        hostname.endsWith('.home.arpa')) return null;
    if (!url.pathname.toLowerCase().endsWith('/manifest.json')) {
      url.pathname = url.pathname.replace(/\/+$/, '') + '/manifest.json';
    }
    return url.toString();
  } catch { return null; }
}

async function readBoundedResponseText(response: Response, limit: number): Promise<string | null> {
  const declared = response.headers.get('content-length');
  if (declared !== null) {
    const size = Number(declared);
    if (!Number.isSafeInteger(size) || size < 0 || size > limit) {
      try { await response.body?.cancel(); } catch { /* best-effort cleanup */ }
      return null;
    }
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
      if (total > limit) {
        try { await reader.cancel(); } catch { /* best-effort cleanup */ }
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
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(bytes);
}

async function readInstalledAddons(env: Env): Promise<InstalledAddon[]> {
  let raw: string | null;
  if (env.NOVAFLIX_DB) {
    const row = await env.NOVAFLIX_DB.prepare("SELECT payload_json FROM app_settings WHERE setting_key = 'addons'").first<{ payload_json: string }>();
    raw = row?.payload_json ?? null;
  } else {
    raw = await requireStore(env).get('addons:v1');
  }
  if (!raw) return [];
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error('Stored addons are invalid');
  return parsed.filter((item): item is InstalledAddon => isRecord(item) &&
    typeof item.manifest_url === 'string' && typeof item.name === 'string' &&
    typeof item.enabled === 'boolean');
}

async function writeInstalledAddons(env: Env, addons: InstalledAddon[]): Promise<void> {
  const serialized = JSON.stringify(addons);
  if (env.NOVAFLIX_DB) {
    await env.NOVAFLIX_DB.prepare("INSERT INTO app_settings (setting_key, payload_json) VALUES ('addons', ?) ON CONFLICT(setting_key) DO UPDATE SET payload_json = excluded.payload_json").bind(serialized).run();
  } else {
    await requireStore(env).put('addons:v1', serialized);
  }
}

async function fetchAddonManifest(manifestUrl: string): Promise<InstalledAddon | null> {
  let response: Response;
  try {
    response = await fetch(manifestUrl, {
      headers: { accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    });
  } catch { return null; }
  if (!response.ok || response.status >= 300) {
    try { await response.body?.cancel(); } catch { /* best-effort cleanup */ }
    return null;
  }
  const text = await readBoundedResponseText(response, 256 * 1024);
  if (text === null) return null;
  let manifest: unknown;
  try { manifest = JSON.parse(text); } catch { return null; }
  if (!isRecord(manifest) || typeof manifest.id !== 'string' || !manifest.id.trim() || manifest.id.length > 200 ||
      typeof manifest.name !== 'string' || !manifest.name.trim() || manifest.name.length > 160) return null;
  const resources = Array.isArray(manifest.resources) ? manifest.resources.slice(0, 128) : [];
  const resourceNames = resources.map((item) => typeof item === 'string' ? item :
    isRecord(item) && typeof item.name === 'string' ? item.name : '').map((name) => name.toLowerCase());
  const stringList = (value: unknown, maxItems: number, maxLength: number): string[] =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' &&
      item.length > 0 && item.length <= maxLength).slice(0, maxItems) : [];
  return {
    manifest_url: manifestUrl,
    name: manifest.name.trim(),
    version: typeof manifest.version === 'string' ? manifest.version.slice(0, 40) : null,
    description: typeof manifest.description === 'string' ? manifest.description.slice(0, 500) : null,
    enabled: true,
    provides_catalog: resourceNames.includes('catalog') || (Array.isArray(manifest.catalogs) && manifest.catalogs.length > 0),
    provides_meta: resourceNames.includes('meta'),
    provides_stream: resourceNames.includes('stream'),
    id_prefixes: stringList(manifest.idPrefixes, 64, 80),
    types: stringList(manifest.types, 32, 40),
  };
}

function validatePlaylistSource(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const source = value.trim();
  if (!source || source.length > 2048) return null;
  try {
    const url = new URL(source);
    const hostname = url.hostname.toLowerCase();
    const isIpLiteral = hostname.includes(':') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname);
    if (url.protocol !== 'https:' || !hostname || url.username || url.password || isIpLiteral) return null;
    if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local') || hostname.endsWith('.internal') || hostname.endsWith('.home.arpa')) return null;
    return url.toString();
  } catch { return null; }
}

async function readArray<T>(kv: KVNamespaceLike, key: string): Promise<T[]> {
  const raw = await kv.get(key);
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? value as T[] : [];
  } catch {
    throw new Error(`Stored value for ${key} is invalid JSON`);
  }
}

async function writeArray<T>(kv: KVNamespaceLike, key: string, value: T[]): Promise<void> {
  await kv.put(key, JSON.stringify(value));
}

function storeUnavailable() {
  return jsonError(503, 'unavailable', 'Persistent storage is not configured. Bind NOVAFLIX_DB (preferred) or NOVAFLIX_KV (temporary compatibility).');
}

function notImplemented(feature: string) {
  return jsonError(501, 'unavailable', `${feature} is not migrated yet. See worker/MIGRATION.md for the remaining integration work.`);
}

const MAX_PLAYBACK_SESSION_BODY_BYTES = 256 * 1024;

async function readBoundedJson(request: Request): Promise<
  { ok: true; value: unknown } | { ok: false; tooLarge: boolean }
> {
  const declaredLength = request.headers.get('content-length');
  if (declaredLength !== null) {
    const size = Number(declaredLength);
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_PLAYBACK_SESSION_BODY_BYTES) {
      return { ok: false, tooLarge: true };
    }
  }
  if (!request.body) return { ok: false, tooLarge: false };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > MAX_PLAYBACK_SESSION_BODY_BYTES) {
        await reader.cancel();
        return { ok: false, tooLarge: true };
      }
      chunks.push(part.value);
    }
  } catch {
    try { await reader.cancel(); } catch { /* best-effort cleanup */ }
    return { ok: false, tooLarge: false };
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(bytes)) as unknown };
  } catch {
    return { ok: false, tooLarge: false };
  }
}

function createPlaybackSessionId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function playbackSessionStub(env: Env, sessionId: string): DurableObjectStubLike | null {
  if (!env.PLAYBACK_SESSIONS || !/^[a-f0-9]{32}$/.test(sessionId)) return null;
  return env.PLAYBACK_SESSIONS.get(env.PLAYBACK_SESSIONS.idFromName(sessionId));
}

function playbackRegistryStub(env: Env): DurableObjectStubLike | null {
  if (!env.PLAYBACK_SESSION_REGISTRY) return null;
  return env.PLAYBACK_SESSION_REGISTRY.get(env.PLAYBACK_SESSION_REGISTRY.idFromName('global'));
}

async function updatePlaybackRegistry(
  stub: DurableObjectStubLike,
  operation: 'register' | 'touch' | 'remove',
  sessionId: string,
): Promise<boolean> {
  const response = await stub.fetch(`https://playback-registry.internal/${operation}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session_id: sessionId }),
  });
  return response.ok;
}

async function readPlaybackSession(stub: DurableObjectStubLike): Promise<PlaybackSessionRecord | null> {
  const response = await stub.fetch('https://playback-session.internal/session');
  if (!response.ok) return null;
  let payload: unknown;
  try { payload = await response.json(); } catch { return null; }
  if (!isRecord(payload) || !isRecord(payload.session)) return null;
  const session = payload.session;
  if (typeof session.provider !== 'string' || typeof session.source_url !== 'string' ||
      typeof session.target_host !== 'string' || !Array.isArray(session.headers) ||
      !Array.isArray(session.subtitle_urls) || !Array.isArray(session.subtitles) ||
      typeof session.source_label !== 'string' || typeof session.created_at !== 'number' ||
      typeof session.last_activity_at !== 'number') return null;
  return session as unknown as PlaybackSessionRecord;
}

function playbackCacheStore(stub: DurableObjectStubLike) {
  return {
    get: (url: string) => stub.fetch(
      `https://playback-session.internal/cache?url=${encodeURIComponent(url)}`,
    ),
    claim: async (url: string, token: string) => {
      const response = await stub.fetch('https://playback-session.internal/cache/claim', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url, token }),
      });
      if (!response.ok) return false;
      try {
        const body: unknown = await response.json();
        return isRecord(body) && body.claimed === true;
      } catch { return false; }
    },
    release: async (url: string, token: string) => {
      await stub.fetch('https://playback-session.internal/cache/release', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url, token }),
      });
    },
    put: async (url: string, contentType: string, body: Uint8Array) => {
      const bytes = body.slice();
      const response = await stub.fetch('https://playback-session.internal/cache', {
        method: 'POST',
        headers: {
          'content-type': contentType,
          'content-length': String(bytes.byteLength),
          'x-cache-url': url,
        },
        body: bytes.buffer,
      });
      if (!response.ok) throw new Error('Playback segment cache write failed');
    },
  };
}

app.use('/api/*', cors({
  // Same-origin requests need no CORS. For split deployments, explicitly set
  // APP_ORIGIN to the one trusted frontend origin instead of allowing every site.
  origin: (origin, c) => c.env?.APP_ORIGIN && origin === c.env.APP_ORIGIN ? origin : '',
  allowMethods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization', 'Range'],
  exposeHeaders: ['Content-Length', 'Content-Range', 'Accept-Ranges', 'Content-Type'],
  maxAge: 86400,
}));

app.use('/api/*', async (c, next) => {
  if (c.req.path === '/api/health') return next();
  // Explicit local-only escape hatch. It cannot be enabled by omission and is
  // ignored unless APP_ENV is exactly development.
  if (c.env?.APP_ENV === 'development' && c.env.ACCESS_AUTH_DISABLED === 'true') return next();
  const issuer = c.env?.CF_ACCESS_ISSUER;
  const audience = c.env?.CF_ACCESS_AUD;
  const allowedEmails = (c.env?.CF_ACCESS_ALLOWED_EMAILS || '').split(',').map((email) => email.trim().toLowerCase()).filter(Boolean);
  if (!issuer || !audience || allowedEmails.length === 0) {
    return jsonError(503, 'auth_unconfigured', 'Cloudflare Access issuer, audience, and owner email allowlist must be configured.');
  }
  const assertion = c.req.header('cf-access-jwt-assertion');
  if (!assertion) return jsonError(401, 'unauthorized', 'A valid Cloudflare Access identity is required.');
  try {
    const claims = await verifyCloudflareAccessJwt(assertion, issuer, audience);
    if (!isAccessEmailAllowed(claims.email, allowedEmails)) {
      return jsonError(403, 'forbidden', 'This Cloudflare Access identity is not authorized for this application.');
    }
  } catch {
    return jsonError(401, 'unauthorized', 'Cloudflare Access identity could not be verified.');
  }
  await next();
});

app.use('*', async (c, next) => {
  c.set('requestId', crypto.randomUUID());
  await next();
});

app.get('/api/health', (c) => c.json({
  status: 'ok',
  runtime: 'cloudflare-workers',
  storage_configured: storageConfigured(c.env ?? {}),
  storage_backend: c.env?.NOVAFLIX_DB ? 'd1' : c.env?.NOVAFLIX_KV ? 'kv-compatibility' : 'unconfigured',
  media_worker_configured: Boolean(c.env?.MEDIA_WORKER_URL && c.env?.MEDIA_WORKER_TOKEN),
}));

// Provider scraping, catalog aggregation, and stream resolution are deliberately
// not faked. They depend on the Rust provider implementations and need dedicated
// ports/adapters before these routes can return production data.
const PROVIDERS = [
  { kind: 'moviebox', label: 'MovieBox', available: false, capabilities: { supports_search: true, supports_pagination: true, supports_series: true, supports_subtitles: true, supports_homepage: true } },
  { kind: 'fourkhdhub', label: '4KHDHub', available: true, capabilities: { supports_search: true, supports_pagination: false, supports_series: true, supports_subtitles: false, supports_homepage: false } },
  { kind: 'dramachi', label: 'Dramachi', available: false, capabilities: { supports_search: true, supports_pagination: true, supports_series: true, supports_subtitles: false, supports_homepage: false } },
  { kind: 'bdix_circleftp', label: 'CircleFTP (BDIX)', available: false, capabilities: { supports_search: true, supports_pagination: false, supports_series: true, supports_subtitles: false, supports_homepage: false } },
  { kind: 'bdix_dhakaflix', label: 'DhakaFlix (BDIX)', available: false, capabilities: { supports_search: true, supports_pagination: false, supports_series: true, supports_subtitles: false, supports_homepage: false } },
  { kind: 'addons', label: 'Addons', available: false, capabilities: { supports_search: true, supports_pagination: true, supports_series: true, supports_subtitles: true, supports_homepage: false } },
] as const;

function providersFor(env: Env) {
  return PROVIDERS.map((provider) => {
    if (provider.kind === 'dramachi') {
      return { ...provider, available: env.DRAMACHI_AUTHORIZED === 'true' };
    }
    if (provider.kind === 'addons') {
      return {
        ...provider,
        available: true,
        capabilities: {
          ...provider.capabilities,
          supports_search: true,
          supports_pagination: false,
          supports_subtitles: false,
        },
      };
    }
    return provider;
  });
}

const DEFAULT_SETTINGS = {
  active_provider: 'dramachi',
  active_theme: '',
  moviebox_enabled: false,
  fourkhdhub_enabled: false,
  dramachi_enabled: false,
  bdix_circleftp_enabled: false,
  bdix_dhakaflix_enabled: false,
  streaming_enabled: true,
  mature_content_enabled: false,
  tv_enabled: true,
  addons_enabled: false,
  download_dir: null,
  default_quality: null,
  autoplay_next_episode: true,
};

async function readSettings(env: Env): Promise<Record<string, unknown>> {
  let stored: Record<string, unknown> = {};
  if (env.NOVAFLIX_DB) {
    const row = await env.NOVAFLIX_DB.prepare("SELECT payload_json FROM app_settings WHERE setting_key = 'web'").first<{ payload_json: string }>();
    stored = row ? JSON.parse(row.payload_json) as Record<string, unknown> : {};
  } else {
    const raw = await requireStore(env).get('settings:v1');
    stored = raw ? JSON.parse(raw) as Record<string, unknown> : {};
  }
  const settings: Record<string, unknown> = { ...DEFAULT_SETTINGS, ...stored };
  const providers = providersFor(env);
  if (env.DRAMACHI_AUTHORIZED === 'true' && stored.dramachi_enabled === undefined) settings.dramachi_enabled = true;
  // Do not surface stale Rust-era enable flags as usable Worker providers.
  const unavailableFlags: Record<string, string> = {
    moviebox: 'moviebox_enabled',
    fourkhdhub: 'fourkhdhub_enabled',
    bdix_circleftp: 'bdix_circleftp_enabled',
    bdix_dhakaflix: 'bdix_dhakaflix_enabled',
    addons: 'addons_enabled',
    dramachi: 'dramachi_enabled',
  };
  for (const [kind, key] of Object.entries(unavailableFlags)) {
    const provider = providers.find((item) => item.kind === kind);
    if (provider && !provider.available) settings[key] = false;
  }
  const active = providers.find((item) => item.kind === settings.active_provider);
  if (!active?.available) settings.active_provider = 'dramachi';
  return settings;
}

async function writeSettings(env: Env, value: Record<string, unknown>): Promise<void> {
  if (env.NOVAFLIX_DB) {
    await env.NOVAFLIX_DB.prepare(`INSERT INTO app_settings (setting_key, payload_json) VALUES ('web', ?)
      ON CONFLICT(setting_key) DO UPDATE SET payload_json = excluded.payload_json`).bind(JSON.stringify(value)).run();
  } else {
    await requireStore(env).put('settings:v1', JSON.stringify(value));
  }
}

app.get('/api/providers', async (c) => {
  try {
    const settings = await readSettings(c.env);
    const enabledKey: Record<string, string> = {
      moviebox: 'moviebox_enabled', fourkhdhub: 'fourkhdhub_enabled',
      dramachi: 'dramachi_enabled', bdix_circleftp: 'bdix_circleftp_enabled',
      bdix_dhakaflix: 'bdix_dhakaflix_enabled', addons: 'addons_enabled',
    };
    return c.json(providersFor(c.env).map((provider) => {
      const key = enabledKey[provider.kind];
      return { ...provider, enabled: provider.available && key ? settings[key] === true : false };
    }));
  } catch { return storeUnavailable(); }
});

app.post('/api/providers/enabled', async (c) => {
  try {
    const body = await c.req.json<{ kind?: string; enabled?: boolean }>();
    const enabledKey: Record<string, string> = {
      moviebox: 'moviebox_enabled', fourkhdhub: 'fourkhdhub_enabled',
      dramachi: 'dramachi_enabled', bdix_circleftp: 'bdix_circleftp_enabled',
      bdix_dhakaflix: 'bdix_dhakaflix_enabled', addons: 'addons_enabled',
    };
    const key = typeof body.kind === 'string' ? enabledKey[body.kind] : undefined;
    if (!key || typeof body.enabled !== 'boolean') return jsonError(400, 'bad_request', 'kind must name a supported provider and enabled must be boolean.');
    const provider = providersFor(c.env).find((item) => item.kind === body.kind);
    if (body.enabled && provider && !provider.available) {
      return jsonError(400, 'bad_request', 'This provider is not available in the Worker migration yet.');
    }
    const settings = await readSettings(c.env);
    settings[key] = body.enabled;
    await writeSettings(c.env, settings);
    return c.json(ack());
  } catch (error) {
    if (error instanceof SyntaxError) return jsonError(400, 'bad_request', 'Request body must contain valid JSON.');
    return storeUnavailable();
  }
});

// Cloudflare Workers cannot reach private BDIX networks on an end-user ISP.
// Report them unavailable instead of pretending a probe succeeded.
app.post('/api/providers/bdix/probe', (c) => c.json({ circleftp: false, dhakaflix: false }));
// Dramachi uses a documented JSON-shaped upstream interface. Keep this adapter
// isolated from the other providers: their signing and HTML parsing flows differ.
const DRAMACHI_DEFAULT_API = 'https://api.nodeobjects.com/';
const DRAMACHI_IMAGE_CDN = 'https://static.nodeobjects.com/thumbnail/';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}


async function fetchAddonSearch(env: Env, query: string): Promise<{ status: number; body: unknown }> {
  if (!storageConfigured(env)) return { status: 503, body: { kind: 'unavailable', error: 'Persistent storage is not configured.' } };
  let addons: InstalledAddon[];
  try {
    const settings = await readSettings(env);
    if (settings.addons_enabled !== true) return { status: 403, body: { kind: 'forbidden', error: 'Addons are disabled in settings.' } };
    addons = await readInstalledAddons(env);
  } catch {
    return { status: 500, body: { kind: 'storage', error: 'Addon settings could not be read.' } };
  }
  const candidates = addons.filter((addon) => addon.enabled && (addon.provides_catalog || addon.provides_meta));
  if (!candidates.length) return { status: 503, body: { kind: 'unavailable', error: 'No enabled catalogue or metadata addon is installed.' } };

  for (const addon of candidates) {
    const manifestUrl = normalizeAddonManifestUrl(addon.manifest_url);
    if (!manifestUrl || manifestUrl !== addon.manifest_url) continue;
    const manifest = new URL(manifestUrl);
    const basePath = manifest.pathname.replace(/\/+manifest\.json$/i, '').replace(/\/$/, '');
    const supportedTypes = addon.types.length
      ? ['movie', 'series'].filter((type) => addon.types.some((entry) =>
        type === 'series' ? ['series', 'tv', 'anime'].includes(entry.toLowerCase()) : entry.toLowerCase() === 'movie'))
      : ['movie', 'series'];
    if (!supportedTypes.length) continue;

    const fetchType = async (type: string) => {
      const upstreamUrl = new URL(manifest.origin);
      upstreamUrl.pathname = basePath + '/catalog/' + type + '/top/search=' + encodeURIComponent(query) + '.json';
      let upstream: Response;
      try {
        upstream = await fetch(upstreamUrl.toString(), {
          headers: { accept: 'application/json' },
          redirect: 'manual',
          signal: AbortSignal.timeout(5_000),
        });
      } catch { return []; }
      if (upstream.status >= 300 && upstream.status < 400) {
        try { await upstream.body?.cancel(); } catch { /* best-effort cleanup */ }
        return [];
      }
      if (!upstream.ok) {
        try { await upstream.body?.cancel(); } catch { /* best-effort cleanup */ }
        return [];
      }
      const rawText = await readBoundedResponseText(upstream, 1024 * 1024);
      if (rawText === null) return [];
      let payload: unknown;
      try { payload = JSON.parse(rawText); } catch { return []; }
      const rows = Array.isArray(payload) ? payload
        : isRecord(payload) && Array.isArray(payload.metas) ? payload.metas
        : isRecord(payload) && Array.isArray(payload.items) ? payload.items
        : isRecord(payload) && Array.isArray(payload.results) ? payload.results : [];
      return rows.slice(0, 50).filter(isRecord).flatMap((item) => {
        const id = typeof item.id === 'string' ? item.id.trim() : '';
        if (!id || id.length > 1800) return [];
        const rawType = typeof item.type === 'string' ? item.type.toLowerCase() : type;
        const itemType = ['series', 'tv', 'anime'].includes(rawType) ? 'series'
          : rawType === 'movie' ? 'movie' : null;
        if (!itemType || itemType !== type) return [];
        const title = addonText(item.name, 300) || addonText(item.title, 300);
        if (!title) return [];
        const rawYear = [item.releaseInfo, item.year, item.released]
          .map((value) => addonText(value, 80)).find(Boolean) ?? null;
        const year = rawYear ? rawYear.match(/\d{4}/)?.[0] ?? rawYear : null;
        const poster = addonSafePoster(item.poster) || addonSafePoster(item.cover);
        return [{
          id: { provider: 'addons', value: itemType + ':' + id },
          title,
          media_type: itemType,
          year,
          poster_url: poster,
          season_count: null,
        }];
      });
    };
    const batches = await Promise.all(supportedTypes.map(fetchType));
    const combined = batches.flat();
    if (combined.length) {
      const seen = new Set<string>();
      return {
        status: 200,
        body: combined.filter((item) => {
          const key = item.id.value;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        }).slice(0, 100),
      };
    }
  }
  return { status: 200, body: [] };
}

app.get('/api/search', async (c) => {
  const provider = (c.req.query('provider') ?? '').trim().toLowerCase();
  const query = (c.req.query('q') ?? c.req.query('query') ?? '').trim();
  const rawPage = c.req.query('page') ?? '1';
  const page = Number(rawPage);
  if (!provider) return jsonError(400, 'bad_request', 'provider is required.');
  if (!['dramachi', 'moviebox', 'fourkhdhub', 'bdix_circleftp', 'bdix_dhakaflix', 'addons'].includes(provider)) {
    return jsonError(400, 'bad_request', 'Unknown provider.');
  }
  if (provider === 'addons') {
    if (!query) return c.json([]);
    if (query.length > 200) return jsonError(400, 'bad_request', 'Search query must be 200 characters or fewer.');
    const result = await fetchAddonSearch(c.env, query);
    return c.json(result.body, result.status as 200);
  }
  if (provider === 'fourkhdhub') {
    if (!query) return c.json([]);
    if (query.length > 200) return jsonError(400, 'bad_request', 'Search query must be 200 characters or fewer.');
    if (!Number.isSafeInteger(page) || page < 1 || page > 1000) {
      return jsonError(400, 'bad_request', 'page must be a whole number between 1 and 1000.');
    }
    if (page !== 1) return notImplemented('4KHDHub search pagination');
    try {
      const items = await searchFourKHdHub(query, c.env.FOURKHDHUB_BASE_URL);
      return c.json(items);
    } catch (error) {
      console.error('4KHDHub search failed:', error instanceof Error ? error.message : 'unknown error');
      return jsonError(502, 'upstream', '4KHDHub search is temporarily unavailable.');
    }
  }
  if (provider !== 'dramachi') return notImplemented(`Search for ${provider}`);
  if (!query) return c.json([]);
  if (c.env.DRAMACHI_AUTHORIZED !== 'true') return jsonError(503, 'source_not_authorized', 'Dramachi is disabled until the owner confirms that this source is authorized and sets DRAMACHI_AUTHORIZED=true.');
  try {
    if (await readSettings(c.env).then((settings) => settings.dramachi_enabled !== true)) return jsonError(503, 'provider_disabled', 'Dramachi is disabled in settings.');
  } catch { return storeUnavailable(); }
  if (!Number.isSafeInteger(page) || page < 1 || page > 1000) {
    return jsonError(400, 'bad_request', 'page must be a whole number between 1 and 1000.');
  }
  try {
    const base = new URL(c.env?.DRAMACHI_API_URL || DRAMACHI_DEFAULT_API);
    if (base.protocol !== 'https:') throw new Error('Dramachi API URL must use HTTPS.');
    base.search = new URLSearchParams({
      interface: 'search', q: query, filter: 'all', page: String(page),
    }).toString();
    const response = await fetch(base.toString(), { signal: AbortSignal.timeout(12000) });
    if (!response.ok) {
      return jsonError(response.status === 429 ? 502 : 502, 'upstream', `Dramachi returned HTTP ${response.status}.`);
    }
    const payload: unknown = await response.json();
    if (!isRecord(payload) || (payload.data !== undefined && !Array.isArray(payload.data))) {
      return jsonError(502, 'upstream', 'Dramachi returned an invalid search response.');
    }
    const rows = Array.isArray(payload.data) ? payload.data : [];
    const items = rows.filter(isRecord).flatMap((row) => {
      const id = typeof row.id === 'string' ? row.id : '';
      const title = typeof row.title === 'string' ? row.title : '';
      if (!id || !title) return [];
      const content = typeof row.content === 'string' ? row.content.toLowerCase() : '';
      const category = typeof row.category === 'string' ? row.category.toLowerCase() : '';
      const isMovie = content === 'movie' || content === 'movies' || category === 'movie' || category === 'movies';
      const thumb = typeof row.thumb === 'string' && row.thumb.trim() ? row.thumb.trim() : null;
      return [{
        id: { provider: 'dramachi', value: id },
        title,
        media_type: isMovie ? 'movie' : 'series',
        year: typeof row.year === 'string' && row.year.trim() ? row.year.trim() : null,
        poster_url: thumb ? new URL(thumb, DRAMACHI_IMAGE_CDN).toString() : null,
        season_count: null,
      }];
    });
    return c.json(items);
  } catch (error) {
    console.error('Dramachi search failed:', error instanceof Error ? error.message : 'unknown error');
    return jsonError(502, 'upstream', 'Dramachi search is temporarily unavailable.');
  }
});

// Match the Rust API's empty type-ahead response. Provider-backed suggestions remain
// intentionally unavailable until an authorized suggestion adapter is ported.
app.get('/api/search/suggest', (c) => {
  const query = (new URL(c.req.url).searchParams.get('q') || '').trim();
  if (!query) return c.json([]);
  return notImplemented('Search suggestions');
});

interface DramachiVersion { version_name?: string; rip?: string; }
interface DramachiSeasonGroup { versions?: DramachiVersion[]; }
interface DramachiAlbum {
  id?: string; title?: string; content?: string; year?: string | null;
  storyline?: string | null; director?: string | null; genres?: string | null; thumb?: string | null;
}
interface DramachiTitlePayload {
  album?: DramachiAlbum[];
  cast?: Array<{ name?: string }>;
  seasons?: Record<string, DramachiSeasonGroup>;
}
interface DramachiEpisode {
  f_title?: string; fid?: string; disk?: string; quality?: string | null; size?: string | null;
}
function seasonNumber(name: string): number {
  const match = /^season\s*(\d+)/i.exec(name.trim());
  return match ? Number(match[1]) : 1;
}
function episodeNumber(name: string, fallback: number): number {
  const cleaned = name.replace(/\s+(720p|1080p|540p|480p|360p|DUB|hi DUB|ENG Subbed Full)$/i, '').trim();
  const match = /(?:EPISODE|EP\\.?|E)\s*[-._ ]?(\d+)/i.exec(cleaned);
  if (match) return Number(match[1]);
  const trailing = /(\d+)\s*$/.exec(cleaned);
  return trailing ? Number(trailing[1]) : fallback;
}
function cleanEpisodeTitle(name: string): string {
  return name.trim().replace(/\s+(720p|1080p|540p|480p|360p|DUB|hi DUB|ENG Subbed Full)$/i, '').trim();
}
async function dramachiJson(url: URL): Promise<unknown> {
  const response = await fetch(url.toString(), { signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw new Error(`Dramachi returned HTTP ${response.status}`);
  return response.json() as Promise<unknown>;
}
function dramachiBase(env: Env): URL {
  const base = new URL(env.DRAMACHI_API_URL || DRAMACHI_DEFAULT_API);
  if (base.protocol !== 'https:') throw new Error('Dramachi API URL must use HTTPS.');
  return base;
}
async function dramachiEpisodes(base: URL, titleId: string, rip: string): Promise<DramachiEpisode[]> {
  const url = new URL(base);
  url.search = new URLSearchParams({ interface: 'eplist', season: rip, id: titleId }).toString();
  const payload: unknown = await dramachiJson(url);
  if (!isRecord(payload) || (payload.episode_list !== undefined && !Array.isArray(payload.episode_list))) {
    throw new Error('Dramachi returned an invalid episode list.');
  }
  return (Array.isArray(payload.episode_list) ? payload.episode_list : []).filter(isRecord) as DramachiEpisode[];
}
function addonText(value: unknown, maxLength = 2000): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value).trim();
  return text ? text.slice(0, maxLength) : null;
}

function addonStringList(value: unknown): string[] {
  const values = typeof value === 'string' ? value.split(',') : Array.isArray(value) ? value : [];
  return values.flatMap((entry) => {
    const item = typeof entry === 'string' ? entry : isRecord(entry) ? entry.name : null;
    return typeof item === 'string' && item.trim() ? [item.trim().slice(0, 160)] : [];
  }).slice(0, 100);
}

function addonSafePoster(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) return null;
    return url.toString();
  } catch { return null; }
}

function addonPositiveInteger(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value
    : typeof value === 'string' && /^\d{1,4}$/.test(value.trim()) ? Number(value.trim()) : NaN;
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

async function fetchAddonMetaDetails(env: Env, compositeId: string): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!storageConfigured(env)) return { status: 503, body: { kind: 'unavailable', error: 'Persistent storage is not configured.' } };
  let settings: Record<string, unknown>;
  let addons: InstalledAddon[];
  try {
    settings = await readSettings(env);
    if (settings.addons_enabled !== true) return { status: 403, body: { kind: 'forbidden', error: 'Addons are disabled in settings.' } };
    addons = await readInstalledAddons(env);
  } catch {
    return { status: 500, body: { kind: 'storage', error: 'Addon settings could not be read.' } };
  }

  const separator = compositeId.indexOf(':');
  const requestedType = separator > 0 ? compositeId.slice(0, separator).toLowerCase() : '';
  const rawId = separator > 0 ? compositeId.slice(separator + 1).trim() : '';
  if (!['movie', 'series'].includes(requestedType) || !rawId || rawId.length > 1800) {
    return { status: 400, body: { kind: 'bad_request', error: 'id must use movie:<id> or series:<id>.' } };
  }

  const typeAliases = requestedType === 'series' ? ['series', 'tv', 'anime'] : ['movie'];
  const addon = addons.find((item) => item.enabled && item.provides_meta &&
    (item.types.length === 0 || item.types.some((entry) => typeAliases.includes(entry.toLowerCase()))) &&
    (item.id_prefixes.length === 0 || item.id_prefixes.some((prefix) => rawId.startsWith(prefix))));
  if (!addon) return { status: 404, body: { kind: 'not_found', error: 'No enabled metadata addon supports this ID.' } };

  const manifestUrl = normalizeAddonManifestUrl(addon.manifest_url);
  if (!manifestUrl || manifestUrl !== addon.manifest_url) {
    return { status: 500, body: { kind: 'storage', error: 'Installed addon manifest URL is invalid.' } };
  }
  const manifest = new URL(manifestUrl);
  const basePath = manifest.pathname.replace(/\/+manifest\.json$/i, '').replace(/\/$/, '');
  const upstreamUrl = new URL(manifest.origin);
  upstreamUrl.pathname = basePath + '/meta/' + requestedType + '/' + encodeURIComponent(rawId) + '.json';

  let upstream: Response;
  try {
    upstream = await fetch(upstreamUrl.toString(), {
      headers: { accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return { status: 502, body: { kind: 'upstream', error: 'Addon metadata could not be reached.' } };
  }
  if (upstream.status >= 300 && upstream.status < 400) {
    try { await upstream.body?.cancel(); } catch { /* best-effort cleanup */ }
    return { status: 502, body: { kind: 'upstream', error: 'Addon metadata redirects are not followed.' } };
  }
  if (!upstream.ok) {
    try { await upstream.body?.cancel(); } catch { /* best-effort cleanup */ }
    return { status: upstream.status === 404 ? 404 : 502, body: { kind: upstream.status === 404 ? 'not_found' : 'upstream', error: 'Addon metadata returned HTTP ' + upstream.status + '.' } };
  }
  const rawText = await readBoundedResponseText(upstream, 1024 * 1024);
  if (rawText === null) return { status: 502, body: { kind: 'upstream', error: 'Addon metadata exceeded the 1 MiB limit or could not be read.' } };

  let payload: unknown;
  try { payload = JSON.parse(rawText); } catch {
    return { status: 502, body: { kind: 'upstream', error: 'Addon metadata returned invalid JSON.' } };
  }
  const detail = isRecord(payload) && isRecord(payload.meta) ? payload.meta : payload;
  if (!isRecord(detail)) return { status: 502, body: { kind: 'upstream', error: 'Addon metadata has an invalid shape.' } };

  const videos = Array.isArray(detail.videos) ? detail.videos.filter(isRecord).slice(0, 500) : [];
  const rawType = typeof detail.type === 'string' ? detail.type.toLowerCase() : requestedType;
  const mediaType = ['series', 'tv', 'anime'].includes(rawType) || videos.length > 0 ? 'series' : 'movie';
  const rawTitle = addonText(detail.name, 300) || addonText(detail.title, 300) || 'Unknown';
  const rawYear = [detail.releaseInfo, detail.year, detail.released].map((value) => addonText(value, 80)).find(Boolean) ?? null;
  const year = rawYear ? rawYear.match(/\d{4}/)?.[0] ?? rawYear : null;
  const primaryGenres = addonStringList(detail.genres);
  const genres = primaryGenres.length > 0 ? primaryGenres : addonStringList(detail.genre);
  const primaryDirector = addonStringList(detail.director);
  const secondaryDirector = addonStringList(detail.directors);
  const writers = addonStringList(detail.writers);
  const writer = addonStringList(detail.writer);
  const directors = primaryDirector.length > 0 ? primaryDirector
    : secondaryDirector.length > 0 ? secondaryDirector
    : writers.length > 0 ? writers : writer;
  const cast = addonStringList(detail.cast);
  const stars = cast.length > 0 ? cast : addonStringList(detail.stars);
  const seasonMap = new Map<number, Map<number, { title: string | null; overview: string | null }>>();
  for (const video of videos) {
    const season = addonPositiveInteger(video.season, 1);
    const episode = addonPositiveInteger(video.episode ?? video.number, 1);
    const episodes = seasonMap.get(season) ?? new Map<number, { title: string | null; overview: string | null }>();
    if (!episodes.has(episode)) {
      episodes.set(episode, {
        title: addonText(video.title, 300) || addonText(video.name, 300),
        overview: addonText(video.overview, 2000) || addonText(video.description, 2000),
      });
    }
    seasonMap.set(season, episodes);
  }
  const seasons = mediaType === 'series'
    ? [...seasonMap.entries()].sort(([a], [b]) => a - b).slice(0, 100).map(([season, episodes]) => ({
      number: season,
      episodes: [...episodes.entries()].sort(([a], [b]) => a - b).slice(0, 200).map(([number, item]) => ({
        season, number, title: item.title, overview: item.overview,
      })),
    }))
    : [];

  return {
    status: 200,
    body: {
      id: { provider: 'addons', value: mediaType + ':' + rawId },
      title: rawTitle,
      media_type: mediaType,
      year,
      description: addonText(detail.description, 5000) || addonText(detail.overview, 5000) || addonText(detail.synopsis, 5000),
      tagline: null,
      imdb_rating: addonText(detail.imdbRating, 40) || addonText(detail.rating, 40),
      director: directors.length ? directors.join(', ').slice(0, 1000) : null,
      stars: stars.length ? stars.join(', ').slice(0, 2000) : null,
      prints: null,
      audios: null,
      poster_url: addonSafePoster(detail.poster) || addonSafePoster(detail.cover) || addonSafePoster(detail.background),
      duration: addonText(detail.runtime, 80),
      genres,
      seasons,
      dubs: [],
    },
  };
}


function addonStreamUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096) return null;
  try {
    const url = new URL(value.trim());
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    const ipLiteral = host.includes(':') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);
    if (url.protocol !== 'https:' || !host || ipLiteral || url.username || url.password ||
        (url.port && url.port !== '443') ||
        host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') ||
        host.endsWith('.internal') || host.endsWith('.home.arpa') || host.endsWith('.test') ||
        host.endsWith('.invalid') || host.endsWith('.example')) return null;
    return url.toString();
  } catch { return null; }
}

function addonStreamHeaders(value: unknown): [string, string][] {
  if (!isRecord(value)) return [];
  const allowed = new Set(['user-agent', 'referer', 'origin', 'range', 'accept', 'accept-language']);
  return Object.entries(value).flatMap(([key, raw]) => {
    const normalized = key.toLowerCase();
    if (!allowed.has(normalized) || typeof raw !== 'string' || raw.length > 1024 ||
        /[\r\n]/.test(raw)) return [];
    return [[normalized, raw] as [string, string]];
  }).slice(0, 8);
}

function addonStreamQuality(text: string): string | null {
  const upper = text.toUpperCase();
  if (/\b(?:2160P|4K|UHD)\b/.test(upper)) return '2160p';
  if (/\b(?:1080P|FHD|FULL\s?HD)\b/.test(upper)) return '1080p';
  if (/\b720P\b/.test(upper)) return '720p';
  if (/\b480P\b/.test(upper)) return '480p';
  return null;
}

function addonStreamCodec(text: string): string | null {
  const upper = text.toUpperCase();
  if (/HEVC|X265|H\.?265/.test(upper)) return 'HEVC/x265';
  if (/X264|H\.?264|AVC/.test(upper)) return 'AVC/x264';
  if (/\bAV1\b/.test(upper)) return 'AV1';
  return null;
}

function addonStreamLanguage(text: string): string | null {
  const upper = text.toUpperCase();
  const candidates: [RegExp, string][] = [
    [/\bHINDI\b|\bHIN\b/, 'Hindi'], [/\bENGLISH\b|\bENG\b/, 'English'],
    [/\bTAMIL\b/, 'Tamil'], [/\bTELUGU\b/, 'Telugu'], [/\bBENGALI\b|\bBEN\b/, 'Bengali'],
    [/\bMALAYALAM\b/, 'Malayalam'], [/\bKANNADA\b/, 'Kannada'], [/\bURDU\b/, 'Urdu'],
    [/\bJAPANESE\b|\bJAP\b/, 'Japanese'], [/\bKOREAN\b|\bKOR\b/, 'Korean'],
    [/\bSPANISH\b/, 'Spanish'], [/\bFRENCH\b/, 'French'], [/\bGERMAN\b/, 'German'],
  ];
  const found = candidates.filter(([pattern]) => pattern.test(upper)).map(([, label]) => label);
  if (/\bDUAL\b/.test(upper)) found.push('Dual Audio');
  if (/\bMULTI\b/.test(upper)) found.push('Multi Audio');
  return found.length ? [...new Set(found)].join(' + ') : null;
}

function addonStreamSize(text: string, videoSize: unknown): number | null {
  if (typeof videoSize === 'number' && Number.isSafeInteger(videoSize) && videoSize > 0) return videoSize;
  const match = text.match(/(?:💾\s*)?(\d+(?:\.\d+)?)\s*(TB|GB|MB)\b/i);
  if (!match) return null;
  const unit = (match[2] ?? '').toUpperCase();
  const amount = Number(match[1] ?? 0);
  const factor = unit === 'TB' ? 1024 ** 4 : unit === 'GB' ? 1024 ** 3 : 1024 ** 2;
  const bytes = amount * factor;
  return Number.isSafeInteger(Math.round(bytes)) && bytes > 0 ? Math.round(bytes) : null;
}

async function fetchAddonStreams(env: Env, compositeId: string, season: number, episode: number): Promise<{ status: number; body: unknown }> {
  if (!storageConfigured(env)) return { status: 503, body: { kind: 'unavailable', error: 'Persistent storage is not configured.' } };
  let addons: InstalledAddon[];
  try {
    const settings = await readSettings(env);
    if (settings.addons_enabled !== true) return { status: 403, body: { kind: 'forbidden', error: 'Addons are disabled in settings.' } };
    addons = await readInstalledAddons(env);
  } catch {
    return { status: 500, body: { kind: 'storage', error: 'Addon settings could not be read.' } };
  }

  const separator = compositeId.indexOf(':');
  const mediaType = separator > 0 ? compositeId.slice(0, separator).toLowerCase() : '';
  const rawId = separator > 0 ? compositeId.slice(separator + 1).trim() : '';
  if (!['movie', 'series'].includes(mediaType) || !rawId || rawId.length > 1800 ||
      (mediaType === 'movie' && (season > 0 || episode > 0)) ||
      ((season === 0) !== (episode === 0))) {
    return { status: 400, body: { kind: 'bad_request', error: 'A valid movie:<id> or series:<id> and a complete season/episode pair are required.' } };
  }

  const aliases = mediaType === 'series' ? ['series', 'tv', 'anime'] : ['movie'];
  const candidates = addons.filter((addon) => addon.enabled && addon.provides_stream &&
    (addon.types.length === 0 || addon.types.some((type) => aliases.includes(type.toLowerCase()))) &&
    (addon.id_prefixes.length === 0 || addon.id_prefixes.some((prefix) => rawId.startsWith(prefix))));
  if (!candidates.length) return { status: 200, body: [] };

  const streamId = mediaType === 'series' && season > 0 ? rawId + ':' + season + ':' + episode : rawId;
  const results = await Promise.all(candidates.map(async (addon) => {
    const manifestUrl = normalizeAddonManifestUrl(addon.manifest_url);
    if (!manifestUrl || manifestUrl !== addon.manifest_url) return [];
    const manifest = new URL(manifestUrl);
    const basePath = manifest.pathname.replace(/\/+manifest\.json$/i, '').replace(/\/$/, '');
    const upstreamUrl = new URL(manifest.origin);
    upstreamUrl.pathname = basePath + '/stream/' + mediaType + '/' + encodeURIComponent(streamId) + '.json';
    let upstream: Response;
    try {
      upstream = await fetch(upstreamUrl.toString(), {
        headers: { accept: 'application/json' },
        redirect: 'manual',
        signal: AbortSignal.timeout(5_000),
      });
    } catch { return []; }
    if (upstream.status >= 300 && upstream.status < 400) {
      try { await upstream.body?.cancel(); } catch { /* best-effort cleanup */ }
      return [];
    }
    if (!upstream.ok) {
      try { await upstream.body?.cancel(); } catch { /* best-effort cleanup */ }
      return [];
    }
    const rawText = await readBoundedResponseText(upstream, 1024 * 1024);
    if (rawText === null) return [];
    let payload: unknown;
    try { payload = JSON.parse(rawText); } catch { return []; }
    const rows = Array.isArray(payload) ? payload
      : isRecord(payload) && Array.isArray(payload.streams) ? payload.streams : [];
    return rows.slice(0, 100).filter(isRecord).flatMap((stream) => {
      if (isRecord(stream.behaviorHints) && stream.behaviorHints.notWebReady === true) return [];
      const url = addonStreamUrl(stream.url);
      if (!url) return [];
      const name = typeof stream.name === 'string' ? stream.name.trim().slice(0, 300) : '';
      const title = typeof stream.title === 'string' ? stream.title.trim().slice(0, 1000) : '';
      const description = typeof stream.description === 'string' ? stream.description.trim().slice(0, 2000) : '';
      const hints = isRecord(stream.behaviorHints) ? stream.behaviorHints : {};
      const combined = [name, title, description].join(' ');
      const rawFilename = [title, description, name].find((value) => value.trim()) ?? (addon.name + ' Stream');
      const filename = (rawFilename.split(/\r?\n/, 1)[0] ?? '').trim().slice(0, 300) || (addon.name + ' Stream');
      const host = new URL(url).hostname.replace(/^www\./, '').split('.')[0] || addon.name;
      const label = (name.split(/\r?\n/).map((value) => value.trim()).find(Boolean) || host).slice(0, 160);
      const bytes = addonStreamSize(combined, hints.videoSize);
      const quality = addonStreamQuality(combined);
      const codec = addonStreamCodec(combined);
      const language = addonStreamLanguage(combined);
      return [{
        provider: 'addons',
        filename,
        quality,
        codec,
        language,
        size_bytes: bytes,
        season: season > 0 ? season : null,
        episode: episode > 0 ? episode : null,
        mirrors: [{
          label: (addon.name + ' · ' + label).slice(0, 200),
          resolver_url: url,
          headers: addonStreamHeaders(hints.headers),
          direct_file: true,
        }],
        resource_id: null,
      }];
    });
  }));

  const seen = new Set<string>();
  const releases = results.flat().filter((release) => {
    const url = release.mirrors[0]?.resolver_url ?? '';
    if (!url || seen.has(url)) return false;
    seen.add(url);
    return true;
  });
  const score = (quality: string | null) => quality === '2160p' ? 40 : quality === '1080p' ? 30 : quality === '720p' ? 20 : quality === '480p' ? 10 : 0;
  releases.sort((a, b) => score(b.quality) - score(a.quality) || (b.size_bytes ?? 0) - (a.size_bytes ?? 0));
  return { status: 200, body: releases.slice(0, 200) };
}

app.get('/api/details', async (c) => {
  const provider = (c.req.query('provider') ?? '').trim().toLowerCase();
  const id = (c.req.query('id') ?? '').trim();
  if (!provider || !id) return jsonError(400, 'bad_request', 'provider and id are required.');
  if (provider === 'fourkhdhub') {
    if (!id.startsWith('/') || id.length > 512) return jsonError(400, 'bad_request', 'A valid 4KHDHub media path is required.');
    try {
      const page = await fetchFourKHdHubPage(id, c.env.FOURKHDHUB_BASE_URL);
      return c.json(parseFourKHdHubDetails(id, page.html, page.base));
    } catch (error) {
      console.error('4KHDHub details failed:', error instanceof Error ? error.message : 'unknown error');
      return jsonError(502, 'upstream', '4KHDHub details are temporarily unavailable.');
    }
  }
  if (provider === 'addons') {
    const result = await fetchAddonMetaDetails(c.env, id);
    return new Response(JSON.stringify(result.body), { status: result.status, headers: { 'content-type': 'application/json; charset=utf-8' } });
  }
  if (provider !== 'dramachi') return notImplemented('Details for ' + provider);
  if (c.env.DRAMACHI_AUTHORIZED !== 'true') return jsonError(503, 'source_not_authorized', 'Dramachi is disabled until the owner confirms that this source is authorized and sets DRAMACHI_AUTHORIZED=true.');
  try {
    if (await readSettings(c.env).then((settings) => settings.dramachi_enabled !== true)) return jsonError(503, 'provider_disabled', 'Dramachi is disabled in settings.');
  } catch { return storeUnavailable(); }
  const [titleId, targetRip] = id.split('::', 2).map((part) => part.trim());
  if (!titleId) return jsonError(400, 'bad_request', 'id must contain a title identifier.');
  try {
    const base = dramachiBase(c.env ?? {});
    const url = new URL(base);
    url.search = new URLSearchParams({ interface: 'title_v2', id: titleId }).toString();
    const payload: unknown = await dramachiJson(url);
    if (!isRecord(payload) || (payload.album !== undefined && !Array.isArray(payload.album))) {
      return jsonError(502, 'upstream', 'Dramachi returned invalid title details.');
    }
    const album = (Array.isArray(payload.album) ? payload.album : []).find(isRecord) as DramachiAlbum | undefined;
    if (!album) return jsonError(404, 'not_found', 'Dramachi title was not found.');
    const seasonsMap = isRecord(payload.seasons) ? payload.seasons as Record<string, DramachiSeasonGroup> : {};
    const seasonKeys = Object.keys(seasonsMap).sort((a, b) => seasonNumber(a) - seasonNumber(b));
    const dubs = Object.entries(seasonsMap).flatMap(([seasonKey, group]) =>
      (Array.isArray(group?.versions) ? group.versions : []).filter(v => typeof v.rip === 'string' && v.rip)
        .map(v => ({ subject_id: `${titleId}::${v.rip}`, language: v.version_name || '', label: seasonKeys.length > 1 ? `${seasonKey}: ${v.version_name || ''}` : (v.version_name || '') }))
    ).sort((a, b) => {
      const priority = (v: string) => /original|^orig$/i.test(v) ? 0 : /english|eng/i.test(v) ? 1 : /dub/i.test(v) ? 2 : 3;
      return priority(a.language) - priority(b.language);
    });
    const isMovie = /^(movie|movies)$/i.test(album.content || '');
    const seasons = isMovie ? [] : await Promise.all(seasonKeys.map(async key => {
      const versions = seasonsMap[key]?.versions || [];
      const selected = (targetRip && versions.find(v => v.rip === targetRip)) || versions[0];
      const rip = selected?.rip || key;
      const number = seasonNumber(key);
      let rows: DramachiEpisode[] = [];
      try { rows = await dramachiEpisodes(base, titleId, rip); } catch { rows = []; }
      const seen = new Set<number>();
      const episodes = rows.map((ep, index) => {
        const n = episodeNumber(ep.f_title || '', index + 1);
        return { n, title: cleanEpisodeTitle(ep.f_title || '') };
      }).filter(ep => {
        if (seen.has(ep.n)) return false;
        seen.add(ep.n); return true;
      }).sort((a, b) => a.n - b.n).map(ep => ({
        season: number, number: ep.n, title: ep.title || null, overview: null,
      }));
      return { number, episodes: episodes.length ? episodes : [{ season: number, number: 1, title: null, overview: null }] };
    }));
    const cast = Array.isArray(payload.cast) ? payload.cast.filter(isRecord).map(v => typeof v.name === 'string' ? v.name.trim() : '').filter(Boolean) : [];
    return c.json({
      id: { provider: 'dramachi', value: targetRip ? `${titleId}::${targetRip}` : titleId },
      title: album.title || '', media_type: isMovie ? 'movie' : 'series',
      year: album.year?.trim() || null, description: album.storyline?.trim() || null,
      tagline: null, imdb_rating: null, director: album.director?.trim() || null,
      stars: cast.length ? cast.join(', ') : null, prints: null, audios: null,
      poster_url: album.thumb?.trim() ? new URL(album.thumb.trim(), DRAMACHI_IMAGE_CDN).toString() : null,
      duration: null,
      genres: (album.genres || '').split(',').map(v => v.trim()).filter(Boolean),
      seasons, dubs,
    });
  } catch (error) {
    console.error('Dramachi details failed:', error instanceof Error ? error.message : 'unknown error');
    return jsonError(502, 'upstream', 'Dramachi details are temporarily unavailable.');
  }
});


const POSTER_HOSTS = new Set(['static.nodeobjects.com']);
const MAX_POSTER_BYTES = 5 * 1024 * 1024;
async function readBoundedBody(response: Response, maxBytes: number): Promise<Uint8Array | null> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}
app.get('/api/poster', async (c) => {
  const raw = (c.req.query('url') || '').trim();
  if (!raw || raw.length > 2048) return jsonError(400, 'bad_request', 'A valid poster URL is required.');
  let url: URL;
  try { url = new URL(raw); } catch { return jsonError(400, 'bad_request', 'Poster URL is invalid.'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !POSTER_HOSTS.has(url.hostname.toLowerCase())) {
    return jsonError(400, 'bad_request', 'Poster host is not approved.');
  }
  try {
    const upstream = await fetch(url.toString(), {
      redirect: 'manual',
      signal: AbortSignal.timeout(10000),
      headers: { Accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif' },
    });
    if (!upstream.ok || upstream.status >= 300) return jsonError(502, 'upstream', 'Poster source is unavailable.');
    const contentType = (upstream.headers.get('content-type') || '').split(';').shift()?.trim().toLowerCase() || '';
    if (!['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/gif'].includes(contentType)) {
      return jsonError(502, 'upstream', 'Poster source did not return a supported image.');
    }
    const declaredSize = Number(upstream.headers.get('content-length') || 0);
    if (declaredSize > MAX_POSTER_BYTES) return jsonError(502, 'upstream', 'Poster image exceeds the size limit.');
    const bytes = await readBoundedBody(upstream, MAX_POSTER_BYTES);
    if (!bytes) return jsonError(502, 'upstream', 'Poster image is empty or exceeds the size limit.');
    return new Response(bytes.buffer as ArrayBuffer, {
      headers: {
        'content-type': contentType,
        'content-length': String(bytes.byteLength),
        'cache-control': 'public, max-age=86400, s-maxage=604800',
        'x-content-type-options': 'nosniff',
      },
    });
  } catch {
    return jsonError(502, 'upstream', 'Poster source is temporarily unavailable.');
  }
});


app.get('/api/homepage', () => notImplemented('Homepage catalog'));

// These are static API contracts from the Rust backend. The adult-only tab is
// intentionally omitted; a settings flag must not expose mature catalogue data.
const HOMEPAGE_TABS = [
  { id: '1', label: 'For You', blurb: 'Movies and series, freshly added', mature: false },
  { id: '19', label: 'Hollywood', blurb: 'Hollywood and international blockbusters', mature: false },
  { id: '2', label: 'Bollywood', blurb: 'Hindi and Bollywood films', mature: false },
  { id: '5', label: 'TV Series', blurb: 'Indian and international television', mature: false },
  { id: '18', label: 'Indian Drama', blurb: 'Romance and family drama serials', mature: false },
  { id: '20', label: 'Reality TV', blurb: 'Reality and competition shows', mature: false },
  { id: '8', label: 'Anime', blurb: 'Japanese animation', mature: false },
  { id: '23', label: 'Kids', blurb: 'Animation and family films', mature: false },
  { id: '7', label: 'Short Films', blurb: 'Independent and short films', mature: false },
] as const;

const BROWSE_PRESETS = [
  { key: 'trending', label: 'Trending', metric: 'trending', sources: ['1', '5', '7'] },
  { key: 'top_rated_all_time', label: 'Top Rated', metric: 'rating', sources: ['1', '2', '5', '19'] },
  { key: 'top_rated_recent', label: 'Top Rated This Month', metric: 'recent_rating', sources: ['1', '2', '18'] },
  { key: 'most_watched', label: 'Most Watched', metric: 'popularity', sources: ['1', '5', '20'] },
] as const;

app.get('/api/homepage/tabs', (c) => c.json(HOMEPAGE_TABS));
app.get('/api/browse/presets', (c) => c.json(BROWSE_PRESETS));
app.get('/api/browse/all', () => notImplemented('Browse catalog'));
app.get('/api/browse/:preset', () => notImplemented('Browse catalog'));
app.get('/api/streams', async (c) => {
  const provider = (c.req.query('provider') ?? '').trim().toLowerCase();
  const id = (c.req.query('id') ?? '').trim();
  if (provider === 'fourkhdhub') {
    if (!id.startsWith('/') || id.length > 512) return jsonError(400, 'bad_request', 'A valid 4KHDHub media path is required.');
    const season = Number(c.req.query('season') ?? 0);
    const episode = Number(c.req.query('episode') ?? 0);
    if (!Number.isSafeInteger(season) || season < 0 || !Number.isSafeInteger(episode) || episode < 0 ||
        (season === 0 && episode !== 0) || (season > 0 && episode === 0)) {
      return jsonError(400, 'bad_request', 'season and episode must be valid non-negative whole numbers.');
    }
    try {
      const page = await fetchFourKHdHubPage(id, c.env.FOURKHDHUB_BASE_URL);
      return c.json(parseFourKHdHubReleases(page.html, page.base, season, episode));
    } catch (error) {
      console.error('4KHDHub streams failed:', error instanceof Error ? error.message : 'unknown error');
      return jsonError(502, 'upstream', '4KHDHub sources are temporarily unavailable.');
    }
  }
  if (provider !== 'addons') return notImplemented('Stream resolution for ' + (provider || 'unknown provider'));
  if (!id) return jsonError(400, 'bad_request', 'id is required.');
  const season = Number(c.req.query('season') ?? 0);
  const episode = Number(c.req.query('episode') ?? 0);
  if (!Number.isSafeInteger(season) || season < 0 || !Number.isSafeInteger(episode) || episode < 0) {
    return jsonError(400, 'bad_request', 'season and episode must be non-negative whole numbers.');
  }
  const result = await fetchAddonStreams(c.env, id, season, episode);
  return c.json(result.body, result.status as 200);
});
app.get('/api/streams/resolutions', () => notImplemented('Resolution discovery'));
app.get('/api/subtitles', () => notImplemented('Subtitle discovery'));

// D1 is the preferred persistence backend. KV remains as a temporary
// compatibility fallback for early local tests; its read/modify/write paths
// are not transactional and must not be used for concurrent production writes.
app.get('/api/history', async (c) => {
  try {
    if (c.env.NOVAFLIX_DB) return c.json(await listD1(c.env.NOVAFLIX_DB, 'history'));
    return c.json(await readArray(requireStore(c.env), 'history:v1'));
  } catch { return storeUnavailable(); }
});

app.post('/api/history', async (c) => {
  try {
    const item: unknown = await c.req.json();
    if (!item || typeof item !== 'object') return jsonError(400, 'bad_request', 'History item must be a JSON object.');
    const row = item as Record<string, unknown>;
    if (typeof row.provider !== 'string' || !row.provider.trim() || row.provider.length > 64 ||
        typeof row.subject_id !== 'string' || !row.subject_id.trim() || row.subject_id.length > 512) {
      return jsonError(400, 'bad_request', 'provider and subject_id are required and must be within their length limits.');
    }
    const season = Number(row.season ?? 0);
    const episode = Number(row.episode ?? 0);
    if (!Number.isInteger(season) || season < 0 || !Number.isInteger(episode) || episode < 0) {
      return jsonError(400, 'bad_request', 'season and episode must be non-negative whole numbers.');
    }
    const stype = Number(row.stype ?? (season > 0 || episode > 0 ? 2 : 1));
    if (![1, 2].includes(stype)) return jsonError(400, 'bad_request', 'stype must be 1 or 2.');
    row.provider = canonicalHistoryProvider(row.provider);
    row.stype = stype;
    row.season = season;
    row.episode = episode;
    if (c.env.NOVAFLIX_DB) await upsertD1History(c.env.NOVAFLIX_DB, row);
    else {
      const kv = requireStore(c.env);
      const rows = await readArray<Record<string, unknown>>(kv, 'history:v1');
      await writeArray(kv, 'history:v1', mergeHistoryRows(rows, row));
    }
    return c.json(ack());
  } catch (error) {
    if (error instanceof SyntaxError) return jsonError(400, 'bad_request', 'Request body must contain valid JSON.');
    return storeUnavailable();
  }
});

async function saveProgress(c: Context<{ Bindings: Env; Variables: Variables }>, completed = false) {
  try {
    const body = await c.req.json<Record<string, unknown>>();
    if (typeof body.provider !== 'string' || !body.provider.trim() ||
        typeof body.subject_id !== 'string' || !body.subject_id.trim()) {
      return jsonError(400, 'bad_request', 'provider and subject_id are required.');
    }
    // The normal progress endpoint sends position/duration. The mark-watched
    // endpoint can receive a WatchHistoryItem, which uses progress_seconds and
    // duration_seconds. Accept both contracts instead of silently resetting it.
    const rawPosition = body.position ?? body.progress_seconds ?? 0;
    const rawDuration = body.duration ?? body.duration_seconds ?? null;
    const position = Number(rawPosition);
    const duration = rawDuration == null ? null : Number(rawDuration);
    const season = Number(body.season ?? 0);
    const episode = Number(body.episode ?? 0);
    if (!Number.isFinite(position) || position < 0 ||
        (duration !== null && (!Number.isFinite(duration) || duration < 0)) ||
        !Number.isInteger(season) || season < 0 || !Number.isInteger(episode) || episode < 0) {
      return jsonError(400, 'bad_request', 'Progress, duration, season, and episode must be valid non-negative numbers.');
    }
    const stype = Number(body.stype ?? (season > 0 || episode > 0 ? 2 : 1));
    if (![1, 2].includes(stype)) return jsonError(400, 'bad_request', 'stype must be 1 or 2.');
    const row = {
      provider: canonicalHistoryProvider(body.provider), subject_id: body.subject_id, title: String(body.title ?? ''),
      season, episode, stype, timestamp: Math.floor(Date.now() / 1000),
      duration_seconds: duration === null ? null : Math.floor(duration),
      progress_seconds: completed ? (duration === null ? 0 : Math.floor(duration)) : Math.floor(position),
      completed: completed || body.completed === true,
      cover_url: body.cover_url ?? null, release_year: String(body.release_year ?? ''),
      stream_filename: body.stream_filename ?? null,
    };
    if (c.env.NOVAFLIX_DB) await upsertD1History(c.env.NOVAFLIX_DB, row);
    else {
      const kv = requireStore(c.env);
      const rows = await readArray<Record<string, unknown>>(kv, 'history:v1');
      await writeArray(kv, 'history:v1', mergeHistoryRows(rows, row));
    }
    return c.json(ack());
  } catch (error) {
    if (error instanceof SyntaxError) return jsonError(400, 'bad_request', 'Request body must contain valid JSON.');
    return storeUnavailable();
  }
}
app.post('/api/history/progress', (c) => saveProgress(c));
app.post('/api/history/mark-watched', (c) => saveProgress(c, true));
app.delete('/api/history/:provider/:subjectId', async (c) => {
  try {
    const provider = canonicalHistoryProvider(c.req.param('provider'));
    const subjectId = c.req.param('subjectId');
    if (c.env.NOVAFLIX_DB) {
      const aliases = historyProviderAliases(provider);
      const placeholders = aliases.map(() => '?').join(', ');
      await c.env.NOVAFLIX_DB.prepare(
        `DELETE FROM library_items WHERE collection = 'history' AND LOWER(TRIM(provider)) IN (${placeholders}) AND subject_id = ?`
      ).bind(...aliases, subjectId).run();
    } else {
      const kv = requireStore(c.env);
      const rows = await readArray<Record<string, unknown>>(kv, 'history:v1');
      await writeArray(kv, 'history:v1', rows.filter((x) => !(canonicalHistoryProvider(x.provider) === provider && x.subject_id === subjectId)));
    }
    return c.json(ack());
  } catch { return storeUnavailable(); }
});
app.delete('/api/history', async (c) => {
  try {
    if (c.env.NOVAFLIX_DB) await clearD1Collection(c.env.NOVAFLIX_DB, 'history');
    else await requireStore(c.env).delete('history:v1');
    return c.json(ack());
  } catch { return storeUnavailable(); }
});

app.get('/api/favorites', async (c) => {
  try {
    if (c.env.NOVAFLIX_DB) return c.json(await listD1(c.env.NOVAFLIX_DB, 'favorites'));
    return c.json(await readArray(requireStore(c.env), 'favorites:v1'));
  } catch { return storeUnavailable(); }
});
app.post('/api/favorites', async (c) => {
  try {
    const item: unknown = await c.req.json();
    if (!item || typeof item !== 'object') return jsonError(400, 'bad_request', 'Favorite item must be a JSON object.');
    const row = item as Record<string, unknown>;
    if (typeof row.provider !== 'string' || !row.provider.trim() || row.provider.length > 64 ||
        typeof row.subject_id !== 'string' || !row.subject_id.trim() || row.subject_id.length > 512) {
      return jsonError(400, 'bad_request', 'provider and subject_id are required and must be within their length limits.');
    }
    const stype = Number(row.stype ?? 1);
    const addedAt = Number(row.added_at ?? Math.floor(Date.now() / 1000));
    if (![1, 2].includes(stype) || !Number.isSafeInteger(addedAt) || addedAt < 0) {
      return jsonError(400, 'bad_request', 'stype must be 1 or 2 and added_at must be a non-negative whole number.');
    }
    row.stype = stype;
    row.added_at = addedAt;
    if (c.env.NOVAFLIX_DB) return c.json({ favorite: await toggleD1Favorite(c.env.NOVAFLIX_DB, row) });
    const kv = requireStore(c.env);
    const rows = await readArray<Record<string, unknown>>(kv, 'favorites:v1');
    const exists = rows.some((x) => x.provider === row.provider && x.subject_id === row.subject_id && Number(x.stype ?? 1) === row.stype);
    await writeArray(kv, 'favorites:v1', exists
      ? rows.filter((x) => !(x.provider === row.provider && x.subject_id === row.subject_id && Number(x.stype ?? 1) === row.stype))
      : [row, ...rows]);
    return c.json({ favorite: !exists });
  } catch (error) {
    if (error instanceof SyntaxError) return jsonError(400, 'bad_request', 'Request body must contain valid JSON.');
    return storeUnavailable();
  }
});
app.delete('/api/favorites', async (c) => {
  try {
    if (c.env.NOVAFLIX_DB) await clearD1Collection(c.env.NOVAFLIX_DB, 'favorites');
    else await requireStore(c.env).delete('favorites:v1');
    return c.json(ack());
  } catch { return storeUnavailable(); }
});

// Settings are persisted as a single document. The UI can migrate before the
// provider-specific settings schema has been fully ported.
app.get('/api/settings', async (c) => {
  try { return c.json(await readSettings(c.env)); }
  catch { return storeUnavailable(); }
});
app.put('/api/settings', async (c) => {
  try {
    const value: unknown = await c.req.json();
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return jsonError(400, 'bad_request', 'Settings must be a JSON object.');
    }
    const merged: Record<string, unknown> = { ...DEFAULT_SETTINGS, ...value as Record<string, unknown> };
    const runtimeProviders = providersFor(c.env);
    const activeProviderAvailable = runtimeProviders.some((provider) => provider.kind === merged.active_provider && provider.available);
    const enabledProviderKeys: Record<string, string> = {
      moviebox: 'moviebox_enabled',
      fourkhdhub: 'fourkhdhub_enabled',
      dramachi: 'dramachi_enabled',
      bdix_circleftp: 'bdix_circleftp_enabled',
      bdix_dhakaflix: 'bdix_dhakaflix_enabled',
      addons: 'addons_enabled',
    };
    const noAvailableProviderEnabled = runtimeProviders.every((provider) => {
      const enabledKey = enabledProviderKeys[provider.kind];
      return !provider.available || !enabledKey || merged[enabledKey] !== true;
    });
    const disabledPlaceholder = noAvailableProviderEnabled &&
      merged.active_provider === 'dramachi' && merged.dramachi_enabled === false;
    if (typeof merged.active_provider !== 'string' || typeof merged.active_theme !== 'string' ||
        merged.active_theme.length > 64 ||
        !['moviebox', 'fourkhdhub', 'dramachi', 'bdix_circleftp', 'bdix_dhakaflix', 'addons'].includes(merged.active_provider) ||
        (!activeProviderAvailable && !disabledPlaceholder)) {
      return jsonError(400, 'bad_request', 'active_provider or active_theme is invalid.');
    }
    for (const key of ['moviebox_enabled','fourkhdhub_enabled','dramachi_enabled','bdix_circleftp_enabled','bdix_dhakaflix_enabled','streaming_enabled','mature_content_enabled','tv_enabled','addons_enabled','autoplay_next_episode']) {
      if (typeof merged[key] !== 'boolean') return jsonError(400, 'bad_request', `${key} must be boolean.`);
    }
    for (const [kind, key] of Object.entries({
      moviebox: 'moviebox_enabled',
      fourkhdhub: 'fourkhdhub_enabled',
      bdix_circleftp: 'bdix_circleftp_enabled',
      bdix_dhakaflix: 'bdix_dhakaflix_enabled',
      addons: 'addons_enabled',
      dramachi: 'dramachi_enabled',
    })) {
      const provider = providersFor(c.env).find((item) => item.kind === kind);
      if (provider && !provider.available && merged[key] === true) {
        return jsonError(400, 'bad_request', `Provider ${kind} is not available in the Worker migration yet.`);
      }
    }
    if (merged.download_dir !== null && (typeof merged.download_dir !== 'string' || merged.download_dir.length > 1024)) {
      return jsonError(400, 'bad_request', 'download_dir must be null or a string of at most 1024 characters.');
    }
    if (merged.default_quality !== null && (typeof merged.default_quality !== 'string' || merged.default_quality.length > 40)) {
      return jsonError(400, 'bad_request', 'default_quality must be null or a string of at most 40 characters.');
    }
    await writeSettings(c.env, merged);
    return c.json(merged);
  } catch (error) {
    if (error instanceof SyntaxError) return jsonError(400, 'bad_request', 'Request body must contain valid JSON.');
    return storeUnavailable();
  }
});
app.post('/api/cache/clear', () => notImplemented('Provider and poster cache invalidation'));

app.get('/api/addons', async (c) => {
  if (!storageConfigured(c.env)) return storeUnavailable();
  try { return c.json(await readInstalledAddons(c.env)); }
  catch { return jsonError(500, 'storage', 'Installed addons could not be read.'); }
});
app.post('/api/addons', async (c) => {
  if (!storageConfigured(c.env)) return storeUnavailable();
  const body = await readBoundedJson(c.req.raw);
  if (!body.ok) return jsonError(body.tooLarge ? 413 : 400, 'bad_request', body.tooLarge ? 'Addon request exceeds the 256 KiB limit.' : 'Request body must be valid JSON.');
  if (!isRecord(body.value) || typeof body.value.manifest_url !== 'string') return jsonError(400, 'bad_request', 'manifest_url is required.');
  const manifestUrl = normalizeAddonManifestUrl(body.value.manifest_url);
  if (!manifestUrl) return jsonError(400, 'bad_request', 'Addon manifest URL must be a public HTTPS URL.');
  const addon = await fetchAddonManifest(manifestUrl);
  if (!addon) return jsonError(502, 'upstream', 'Addon manifest could not be fetched or validated.');
  try {
    const addons = await readInstalledAddons(c.env);
    if (!addons.some((item) => item.manifest_url === manifestUrl) && addons.length >= 50) return jsonError(400, 'bad_request', 'At most 50 addons can be installed.');
    const next = addons.filter((item) => item.manifest_url !== manifestUrl);
    next.push(addon);
    await writeInstalledAddons(c.env, next);
    return c.json(addon);
  } catch { return jsonError(500, 'storage', 'Installed addons could not be saved.'); }
});
app.delete('/api/addons/:index', async (c) => {
  if (!storageConfigured(c.env)) return storeUnavailable();
  const index = Number(c.req.param('index'));
  if (!Number.isSafeInteger(index) || index < 0) return jsonError(404, 'not_found', 'No addon at that index.');
  try {
    const addons = await readInstalledAddons(c.env);
    if (index >= addons.length) return jsonError(404, 'not_found', 'No addon at that index.');
    addons.splice(index, 1);
    await writeInstalledAddons(c.env, addons);
    return c.json(ack());
  } catch { return jsonError(500, 'storage', 'Installed addons could not be updated.'); }
});
app.post('/api/addons/:index/toggle', async (c) => {
  if (!storageConfigured(c.env)) return storeUnavailable();
  const index = Number(c.req.param('index'));
  if (!Number.isSafeInteger(index) || index < 0) return jsonError(404, 'not_found', 'No addon at that index.');
  const body = await readBoundedJson(c.req.raw);
  if (!body.ok) return jsonError(body.tooLarge ? 413 : 400, 'bad_request', 'Request body must be valid JSON within 256 KiB.');
  if (!isRecord(body.value) || typeof body.value.enabled !== 'boolean') return jsonError(400, 'bad_request', 'enabled must be a boolean.');
  try {
    const addons = await readInstalledAddons(c.env);
    if (!addons[index]) return jsonError(404, 'not_found', 'No addon at that index.');
    addons[index].enabled = body.value.enabled;
    await writeInstalledAddons(c.env, addons);
    return c.json(ack());
  } catch { return jsonError(500, 'storage', 'Installed addons could not be updated.'); }
});
app.get('/api/addons/catalog', async (c) => {
  if (!storageConfigured(c.env)) return storeUnavailable();
  try {
    const settings = await readSettings(c.env);
    if (settings.addons_enabled !== true) {
      return jsonError(403, 'forbidden', 'Addons are disabled in settings.');
    }
  } catch {
    return storeUnavailable();
  }
  const manifestUrl = normalizeAddonManifestUrl(c.req.query('manifest'));
  const type = c.req.query('type')?.trim().toLowerCase() ?? '';
  const catalogId = c.req.query('id')?.trim() ?? '';
  if (!manifestUrl || !['movie', 'series'].includes(type) ||
      !/^[a-zA-Z0-9_-]{1,80}$/.test(catalogId)) {
    return jsonError(400, 'bad_request', 'A valid installed addon manifest, media type, and catalog ID are required.');
  }

  let addon: InstalledAddon | undefined;
  try {
    addon = (await readInstalledAddons(c.env)).find((item) =>
      item.manifest_url === manifestUrl && item.enabled && item.provides_catalog);
  } catch {
    return jsonError(500, 'storage', 'Installed addons could not be read.');
  }
  if (!addon) return jsonError(404, 'not_found', 'The requested addon is not installed, enabled, or does not provide catalogs.');
  if (addon.types.length > 0 && !addon.types.some((entry) => entry.toLowerCase() === type)) {
    return jsonError(400, 'bad_request', 'The addon does not provide this media type.');
  }

  const manifest = new URL(manifestUrl);
  const basePath = manifest.pathname.replace(/\/+manifest\.json$/i, '').replace(/\/$/, '');
  const upstreamUrl = new URL(manifest.origin);
  upstreamUrl.pathname = `${basePath}/catalog/${encodeURIComponent(type)}/${encodeURIComponent(catalogId)}.json`;
  let upstream: Response;
  try {
    upstream = await fetch(upstreamUrl.toString(), {
      headers: { accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return jsonError(502, 'upstream', 'Addon catalog could not be reached.');
  }
  if (upstream.status >= 300 && upstream.status < 400) {
    try { await upstream.body?.cancel(); } catch { /* best-effort cleanup */ }
    return jsonError(502, 'upstream', 'Addon catalog redirects are not followed.');
  }
  if (!upstream.ok) {
    try { await upstream.body?.cancel(); } catch { /* best-effort cleanup */ }
    return jsonError(502, 'upstream', `Addon catalog returned HTTP ${upstream.status}.`);
  }

  const rawText = await readBoundedResponseText(upstream, 1024 * 1024);
  if (rawText === null) return jsonError(502, 'upstream', 'Addon catalog response exceeded the 1 MiB limit or could not be read.');
  let payload: unknown;
  try { payload = JSON.parse(rawText); } catch {
    return jsonError(502, 'upstream', 'Addon catalog returned invalid JSON.');
  }
  const rows = Array.isArray(payload) ? payload
    : isRecord(payload) && Array.isArray(payload.metas) ? payload.metas
    : isRecord(payload) && Array.isArray(payload.items) ? payload.items
    : isRecord(payload) && Array.isArray(payload.results) ? payload.results
    : [];
  const items = rows.slice(0, 100).filter(isRecord).flatMap((item) => {
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id || id.length > 2048) return [];
    const name = typeof item.name === 'string' && item.name.trim()
      ? item.name.trim()
      : typeof item.title === 'string' && item.title.trim() ? item.title.trim() : 'Unknown';
    const itemType = typeof item.type === 'string' ? item.type.toLowerCase() : type;
    const itemMediaType = ['series', 'tv', 'anime'].includes(itemType) ? 'series'
      : itemType === 'movie' ? 'movie' : null;
    if (!itemMediaType || itemMediaType !== type) return [];
    const rawYear = [item.releaseInfo, item.year, item.released].find((value) =>
      typeof value === 'string' || typeof value === 'number');
    const yearMatch = rawYear === undefined ? null : String(rawYear).match(/\d{4}/);
    const poster = typeof item.poster === 'string' ? item.poster
      : typeof item.cover === 'string' ? item.cover : null;
    return [{
      id: { provider: 'addons', value: `${itemMediaType}:${id}` },
      title: name,
      media_type: itemMediaType,
      year: yearMatch?.[0] ?? null,
      poster_url: poster,
      season_count: null,
    }];
  });
  return c.json(items);
});

app.get('/api/downloads', (c) => proxyMediaWorkerRequest(c.req.raw, c.env, c.get('requestId')));
app.post('/api/downloads', (c) => proxyMediaWorkerRequest(c.req.raw, c.env, c.get('requestId')));
app.delete('/api/downloads', (c) => proxyMediaWorkerRequest(c.req.raw, c.env, c.get('requestId')));
app.get('/api/downloads/direct', (c) => proxyMediaWorkerRequest(c.req.raw, c.env, c.get('requestId')));
app.get('/api/downloads/stream', (c) => proxyMediaWorkerRequest(c.req.raw, c.env, c.get('requestId')));
app.get('/api/downloads/:id/file', (c) => proxyMediaWorkerRequest(c.req.raw, c.env, c.get('requestId')));
app.post('/api/downloads/:id/pause', (c) => proxyMediaWorkerRequest(c.req.raw, c.env, c.get('requestId')));
app.post('/api/downloads/:id/resume', (c) => proxyMediaWorkerRequest(c.req.raw, c.env, c.get('requestId')));
app.post('/api/downloads/:id/cancel', (c) => proxyMediaWorkerRequest(c.req.raw, c.env, c.get('requestId')));
app.delete('/api/downloads/:id', (c) => proxyMediaWorkerRequest(c.req.raw, c.env, c.get('requestId')));

app.post('/api/playback/session', async (c) => {
  const registry = playbackRegistryStub(c.env);
  if (!c.env.PLAYBACK_SESSIONS || !registry || !(c.env.PLAYBACK_ALLOWED_HOSTS || '').trim()) {
    return jsonError(503, 'unavailable', 'Playback session, registry, and owner-approved host allowlist bindings must be configured.');
  }
  const parsedBody = await readBoundedJson(c.req.raw);
  if (!parsedBody.ok) {
    return parsedBody.tooLarge
      ? jsonError(413, 'bad_request', 'Playback session request body exceeds the 256 KiB limit.')
      : jsonError(400, 'bad_request', 'Request body must be valid JSON.');
  }
  const input = parsedBody.value;
  if (!isRecord(input)) return jsonError(400, 'bad_request', 'Playback session body must be a JSON object.');

  const sessionId = createPlaybackSessionId();
  const stub = playbackSessionStub(c.env, sessionId);
  if (!stub) return jsonError(503, 'unavailable', 'Playback session storage is not configured.');
  try {
    const created = await stub.fetch('https://playback-session.internal/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
    let payload: unknown;
    try { payload = await created.json(); } catch {
      return jsonError(502, 'upstream', 'Playback session storage returned an invalid response.');
    }
    if (!created.ok || !isRecord(payload) || !isRecord(payload.session)) {
      const status = created.status >= 400 && created.status <= 599 ? created.status : 502;
      const kind = isRecord(payload) && typeof payload.kind === 'string' ? payload.kind : 'bad_request';
      const message = isRecord(payload) && typeof payload.error === 'string' ? payload.error : 'Playback session request was rejected.';
      return jsonError(status as 400 | 401 | 403 | 404 | 500 | 501 | 502 | 503, kind, message);
    }
    const session = payload.session as unknown as PlaybackSessionRecord;
    if (!await updatePlaybackRegistry(registry, 'register', sessionId)) {
      await stub.fetch('https://playback-session.internal/session', { method: 'DELETE' }).catch(() => undefined);
      return jsonError(503, 'unavailable', 'Playback session registry could not reserve a session slot.');
    }
    const sourceUrl = new URL(session.source_url);
    const proxyBase = `${new URL(c.req.url).origin}/api/playback/${sessionId}`;
    const manifestPath = `/${sourceUrl.protocol.slice(0, -1)}/${sourceUrl.host}${sourceUrl.pathname}${sourceUrl.search}`;
    const manifestUrl = proxyBase + manifestPath;
    return c.json({
      session_id: sessionId,
      manifest_url: manifestUrl,
      proxy_base: proxyBase,
      // Keep the Rust response shape, but never return provider credentials to
      // the browser. All upstream headers remain inside Durable Object storage.
      source: {
        provider: session.provider,
        url: session.source_url,
        headers: [],
        subtitle: session.subtitle,
        source_label: session.source_label,
        max_height: session.max_height,
      },
    }, 201);
  } catch {
    return jsonError(502, 'upstream', 'Playback session storage is temporarily unavailable.');
  }
});

app.on(['GET', 'HEAD'], '/api/playback/:sid/*', async (c) => {
  const sessionId = c.req.param('sid');
  const stub = playbackSessionStub(c.env, sessionId);
  const registry = playbackRegistryStub(c.env);
  if (!stub || !registry) return jsonError(404, 'not_found', 'Playback session not found or expired.');
  try {
    const session = await readPlaybackSession(stub);
    if (!session || !await updatePlaybackRegistry(registry, 'touch', sessionId)) {
      return jsonError(404, 'not_found', 'Playback session not found or expired.');
    }
    const url = new URL(c.req.url);
    const prefix = `/api/playback/${sessionId}`;
    const pathAndQuery = url.pathname.slice(prefix.length) + url.search;
    return await handlePlaybackProxyRequest(
      c.req.method,
      pathAndQuery,
      c.req.header('range'),
      session,
      `${url.origin}${prefix}`,
      fetch,
      playbackCacheStore(stub),
    );
  } catch {
    return jsonError(502, 'upstream', 'Playback proxy request could not be completed.');
  }
});

// Playlist configuration is persisted, but this route does not fetch or proxy
// media. The owner must add only playlists they own or are licensed to use.
app.get('/api/tv/playlists', async (c) => {
  try { return c.json((await readTvSettings(c.env)).playlists); }
  catch { return storeUnavailable(); }
});
app.post('/api/tv/playlists', async (c) => {
  try {
    const body: unknown = await c.req.json();
    if (!isRecord(body)) return jsonError(400, 'bad_request', 'Request body must be a JSON object.');
    const source = validatePlaylistSource(body.source);
    if (!source) return jsonError(400, 'bad_request', 'source must be a valid HTTPS playlist URL without embedded credentials or a local hostname.');
    const settings = await readTvSettings(c.env);
    if (settings.playlists.includes(source)) return jsonError(400, 'bad_request', 'That playlist is already added.');
    if (settings.playlists.length >= 50) return jsonError(400, 'bad_request', 'At most 50 playlists can be configured.');
    settings.playlists.push(source);
    await writeTvSettings(c.env, settings);
    return c.json(settings.playlists);
  } catch (error) {
    if (error instanceof SyntaxError) return jsonError(400, 'bad_request', 'Request body must contain valid JSON.');
    return storeUnavailable();
  }
});
app.delete('/api/tv/playlists/:index', async (c) => {
  try {
    const index = Number(c.req.param('index'));
    if (!Number.isSafeInteger(index) || index < 0) return jsonError(400, 'bad_request', 'Playlist index must be a non-negative whole number.');
    const settings = await readTvSettings(c.env);
    if (index >= settings.playlists.length) return jsonError(404, 'not_found', 'No playlist at that index.');
    settings.playlists.splice(index, 1);
    await writeTvSettings(c.env, settings);
    return c.json(settings.playlists);
  } catch { return storeUnavailable(); }
});
const MAX_TV_PLAYLIST_BYTES = 15 * 1024 * 1024;
const MAX_TV_CHANNELS = 2000;

function approvedTvPlaylistUrl(raw: string, env: Env): URL | null {
  try {
    const url = new URL(raw);
    const allowedHosts = (env.TV_ALLOWED_HOSTS || '').split(',').map((host) => host.trim().toLowerCase()).filter(Boolean);
    const hostname = url.hostname.toLowerCase();
    const isIpLiteral = hostname.includes(':') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || isIpLiteral ||
        hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local') ||
        hostname.endsWith('.internal') || hostname.endsWith('.home.arpa') || !allowedHosts.includes(hostname)) return null;
    return url;
  } catch { return null; }
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function decodeBase64Url(value: string): Uint8Array {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4);
  const binary = atob(normalized);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function tvSessionKey(env: Env, usage: KeyUsage[]): Promise<CryptoKey | null> {
  const secret = env.TV_SESSION_SECRET || '';
  if (secret.length < 32) return null;
  return crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, usage);
}

async function createTvSessionToken(source: string, env: Env): Promise<string | null> {
  if (!isApprovedTvStreamUrl(source, env)) return null;
  const key = await tvSessionKey(env, ['sign']);
  if (!key) return null;
  const payload = encodeBase64Url(new TextEncoder().encode(JSON.stringify({
    source, exp: Math.floor(Date.now() / 1000) + 1800,
  })));
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload)));
  return payload + '.' + encodeBase64Url(signature);
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

async function verifyTvSessionToken(token: string, env: Env): Promise<{ source: string; exp: number } | null> {
  if (!token || token.length > 4096) return null;
  const [payloadPart, signaturePart, extra] = token.split('.');
  if (!payloadPart || !signaturePart || extra !== undefined ||
      !/^[A-Za-z0-9_-]+$/.test(payloadPart) || !/^[A-Za-z0-9_-]+$/.test(signaturePart)) return null;
  try {
    const signature = decodeBase64Url(signaturePart);
    // Reject non-canonical base64url encodings: different final characters can
    // decode to the same bytes when the unused trailing bits are ignored.
    if (encodeBase64Url(signature) !== signaturePart) return null;
    const key = await tvSessionKey(env, ['verify']);
    if (!key) return null;
    const valid = await crypto.subtle.verify('HMAC', key, toArrayBuffer(signature), new TextEncoder().encode(payloadPart));
    if (!valid) return null;
    const payload: unknown = JSON.parse(new TextDecoder().decode(decodeBase64Url(payloadPart)));
    if (!isRecord(payload) || typeof payload.source !== 'string' || typeof payload.exp !== 'number') return null;
    const now = Math.floor(Date.now() / 1000);
    if (payload.exp < now || payload.exp > now + 1860 || !isApprovedTvStreamUrl(payload.source, env)) return null;
    return { source: payload.source, exp: payload.exp };
  } catch { return null; }
}

function isWithinTvSessionScope(targetRaw: string, sourceRaw: string): boolean {
  try {
    const target = new URL(targetRaw);
    const source = new URL(sourceRaw);
    if (target.origin !== source.origin) return false;
    const basePath = source.pathname.slice(0, source.pathname.lastIndexOf('/') + 1);
    return basePath === '/' ? target.pathname === source.pathname : target.pathname.startsWith(basePath);
  } catch { return false; }
}

function parseM3uPlaylist(source: string): Array<{ id: string; tvg_id: string | null; name: string; logo: string; group: string; country: string | null; stream_url: string; url: string }> {
  const channels: Array<{ id: string; tvg_id: string | null; name: string; logo: string; group: string; country: string | null; stream_url: string; url: string }> = [];
  let pending: { tvg_id: string | null; name: string; logo: string; group: string; country: string | null } | null = null;
  const attr = (line: string, key: string): string | null => {
    const match = new RegExp(key + '="([^"]*)"', 'i').exec(line);
    return match?.[1]?.trim() || null;
  };
  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF:')) {
      const comma = line.indexOf(',');
      const name = comma >= 0 ? line.slice(comma + 1).trim() : '';
      pending = {
        tvg_id: attr(line, 'tvg-id'), name: name.slice(0, 200),
        logo: attr(line, 'tvg-logo') || '', group: attr(line, 'group-title') || '',
        country: attr(line, 'tvg-country'),
      };
      continue;
    }
    if (line.startsWith('#')) continue;
    if (!pending) continue;
    try {
      const stream = new URL(line);
      if (!['http:', 'https:'].includes(stream.protocol) || stream.username || stream.password) { pending = null; continue; }
      const streamUrl = stream.toString();
      const classification = [pending.tvg_id || '', pending.name, pending.group].join(' ');
      if (/(?:^|[^a-z0-9])(?:adult|xxx|porn(?:o)?|erotic|hentai|18\+|sex|casino|sportsbook|sports betting|betting|gambling|poker|lottery|wager|slots)(?:$|[^a-z0-9])/i.test(classification)) {
        pending = null;
        continue;
      }
      channels.push({
        id: pending.tvg_id || streamUrl, tvg_id: pending.tvg_id,
        name: pending.name || stream.hostname, logo: pending.logo,
        group: pending.group, country: pending.country, stream_url: streamUrl, url: streamUrl,
      });
      if (channels.length >= MAX_TV_CHANNELS) break;
    } catch { /* Ignore malformed stream URLs. */ }
    pending = null;
  }
  return channels;
}

function isApprovedTvStreamUrl(raw: string, env: Env): boolean {
  try {
    const url = new URL(raw);
    const hostname = url.hostname.toLowerCase();
    const allowedHosts = (env.TV_STREAM_ALLOWED_HOSTS || '').split(',').map((host) => host.trim().toLowerCase()).filter(Boolean);
    const isIpLiteral = hostname.includes(':') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port && !isIpLiteral &&
      hostname !== 'localhost' && !hostname.endsWith('.localhost') && !hostname.endsWith('.local') &&
      !hostname.endsWith('.internal') && !hostname.endsWith('.home.arpa') && allowedHosts.includes(hostname);
  } catch { return false; }
}

async function fetchTvPlaylist(raw: string, env: Env) {
  const url = approvedTvPlaylistUrl(raw, env);
  if (!url) throw new Error('TV playlist host is not in TV_ALLOWED_HOSTS');
  const response = await fetch(url.toString(), { redirect: 'manual', signal: AbortSignal.timeout(10000), headers: { Accept: 'application/vnd.apple.mpegurl, application/x-mpegURL, text/plain' } });
  if (!response.ok || response.status >= 300) throw new Error('TV playlist source is unavailable or redirected');
  const declaredSize = Number(response.headers.get('content-length') || 0);
  if (declaredSize > MAX_TV_PLAYLIST_BYTES) throw new Error('TV playlist exceeds the size limit');
  const bytes = await readBoundedBody(response, MAX_TV_PLAYLIST_BYTES);
  if (!bytes) throw new Error('TV playlist is empty or exceeds the size limit');
  return parseM3uPlaylist(new TextDecoder().decode(bytes)).filter((channel) => isApprovedTvStreamUrl(channel.stream_url, env));
}

app.get('/api/tv/channels', async (c) => {
  try {
    const settings = await readTvSettings(c.env);
    const appSettings = await readSettings(c.env);
    if (appSettings.tv_enabled !== true) return c.json([]);
    const requested = (c.req.query('playlist') || '').trim();
    const sources = requested ? settings.playlists.filter((source) => source === requested) : settings.playlists;
    if (requested && sources.length === 0) return jsonError(404, 'not_found', 'Unknown playlist.');
    if (sources.length === 0) return c.json([]);
    if (!(c.env.TV_ALLOWED_HOSTS || '').trim() || !(c.env.TV_STREAM_ALLOWED_HOSTS || '').trim()) return jsonError(503, 'tv_sources_unconfigured', 'Configure exact TV_ALLOWED_HOSTS and TV_STREAM_ALLOWED_HOSTS hostnames before fetching playlists.');
    const channels = [] as ReturnType<typeof parseM3uPlaylist>;
    for (const source of sources) {
      try { channels.push(...await fetchTvPlaylist(source, c.env)); }
      catch { /* A failed source must not hide channels from other approved playlists. */ }
      if (channels.length >= MAX_TV_CHANNELS) break;
    }
    const seen = new Set<string>();
    const unique = channels.filter((channel) => {
      if (seen.has(channel.stream_url)) return false;
      seen.add(channel.stream_url); return true;
    }).slice(0, MAX_TV_CHANNELS);
    const withSessions = await Promise.all(unique.map(async (channel) => ({
      ...channel,
      playback_token: await createTvSessionToken(channel.stream_url, c.env),
    })));
    return c.json(withSessions);
  } catch { return storeUnavailable(); }
});
const MAX_TV_MANIFEST_BYTES = 2 * 1024 * 1024;

function resolveTvManifestReference(baseUrl: URL, reference: string): URL {
  const resolved = new URL(reference, baseUrl);
  const absolute = /^[a-z][a-z0-9+.-]*:/i.test(reference) || reference.startsWith('//');
  if (!absolute && !reference.includes('?') && baseUrl.search) resolved.search = baseUrl.search;
  return resolved;
}

function rewriteTvManifest(source: string, baseUrl: URL, env: Env, proxyOrigin: string, sessionToken: string, sessionSource: string): string | null {
  const output: string[] = [];
  const proxyUrl = (url: URL) => new URL('/api/tv/stream?url=' + encodeURIComponent(url.toString()) + '&session=' + encodeURIComponent(sessionToken), proxyOrigin).toString();
  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) { output.push(''); continue; }
    if (line.startsWith('#')) {
      let rejected = false;
      const rewritten = line.replace(/URI="([^"]+)"/gi, (_match, reference: string) => {
        try {
          const resolved = resolveTvManifestReference(baseUrl, reference);
          if (!isApprovedTvStreamUrl(resolved.toString(), env) || !isWithinTvSessionScope(resolved.toString(), sessionSource)) { rejected = true; return ''; }
          return 'URI="' + proxyUrl(resolved) + '"';
        } catch { rejected = true; return ''; }
      });
      if (rejected) return null;
      output.push(rewritten);
      continue;
    }
    try {
      const resolved = resolveTvManifestReference(baseUrl, line);
      if (!isApprovedTvStreamUrl(resolved.toString(), env) || !isWithinTvSessionScope(resolved.toString(), sessionSource)) return null;
      output.push(proxyUrl(resolved));
    } catch { return null; }
  }
  return output.join('\n') + '\n';
}

async function cancelTvUpstreamBody(response: Response): Promise<void> {
  try { await response.body?.cancel(); } catch { /* best-effort cleanup */ }
}

app.on(['GET', 'HEAD'], '/api/tv/stream', async (c) => {
  const raw = (c.req.query('url') || '').trim();
  const sessionToken = (c.req.query('session') || '').trim();
  if (!raw || raw.length > 4096) return jsonError(400, 'bad_request', 'A valid TV stream URL is required.');
  if (!(c.env.TV_STREAM_ALLOWED_HOSTS || '').trim() || !(c.env.TV_SESSION_SECRET || '').trim()) return jsonError(503, 'tv_sources_unconfigured', 'Configure TV_STREAM_ALLOWED_HOSTS and TV_SESSION_SECRET before proxying TV streams.');
  const session = await verifyTvSessionToken(sessionToken, c.env);
  if (!session || !isApprovedTvStreamUrl(raw, c.env) || !isWithinTvSessionScope(raw, session.source)) return jsonError(403, 'forbidden', 'A valid channel playback session is required for this stream URL.');
  const range = c.req.header('range');
  if (range && (range.length > 128 || !/^bytes=\d*-\d*$/.test(range.trim()))) {
    return jsonError(400, 'bad_request', 'Only a single valid byte range is supported.');
  }
  try {
    const upstream = await fetch(raw, {
      method: c.req.method,
      redirect: 'manual',
      signal: AbortSignal.timeout(10000),
      headers: { Accept: '*/*', ...(range ? { Range: range } : {}) },
    });
    if (![200, 206, 416].includes(upstream.status) || upstream.status >= 300 && upstream.status !== 416) {
      await cancelTvUpstreamBody(upstream);
      return jsonError(502, 'upstream', 'TV stream source is unavailable or redirected.');
    }
    const contentType = (upstream.headers.get('content-type') || '').toLowerCase();
    const isDash = c.req.method === 'GET' && (contentType.includes('dash+xml') || new URL(raw).pathname.toLowerCase().endsWith('.mpd'));
    if (isDash) {
      await cancelTvUpstreamBody(upstream);
      return notImplemented('DASH manifest rewriting');
    }
    const manifest = c.req.method === 'GET' && (contentType.includes('mpegurl') || new URL(raw).pathname.toLowerCase().endsWith('.m3u8'));
    if (manifest && range) {
      await cancelTvUpstreamBody(upstream);
      return jsonError(400, 'bad_request', 'Byte ranges are not supported for HLS manifests.');
    }
    if (manifest) {
      const declaredSize = Number(upstream.headers.get('content-length') || 0);
      if (declaredSize > MAX_TV_MANIFEST_BYTES) {
        await cancelTvUpstreamBody(upstream);
        return jsonError(502, 'upstream', 'TV manifest exceeds the size limit.');
      }
      const bytes = await readBoundedBody(upstream, MAX_TV_MANIFEST_BYTES);
      if (!bytes) return jsonError(502, 'upstream', 'TV manifest is empty or exceeds the size limit.');
      const rewritten = rewriteTvManifest(new TextDecoder().decode(bytes), new URL(raw), c.env, new URL(c.req.url).origin, sessionToken, session.source);
      if (rewritten === null) return jsonError(502, 'upstream', 'TV manifest references a host outside the approved stream allowlist.');
      return new Response(rewritten, { status: 200, headers: {
        'content-type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
      } });
    }
    const headers = new Headers({ 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'accept-ranges': 'bytes' });
    if (upstream.headers.has('content-type')) headers.set('content-type', upstream.headers.get('content-type')!);
    if (upstream.headers.has('content-range')) headers.set('content-range', upstream.headers.get('content-range')!);
    if (upstream.headers.has('content-length') && !upstream.headers.has('content-encoding')) headers.set('content-length', upstream.headers.get('content-length')!);
    return new Response(c.req.method === 'HEAD' ? null : upstream.body, { status: upstream.status, headers });
  } catch {
    return jsonError(502, 'upstream', 'TV stream source is temporarily unavailable.');
  }
});
app.options('/api/tv/stream', () => new Response(null, { status: 204 }));
app.post('/api/tv/refresh', async (c) => {
  try {
    const settings = await readTvSettings(c.env);
    if (settings.playlists.length === 0) return jsonError(400, 'bad_request', 'No TV playlists are configured.');
    if (!(c.env.TV_ALLOWED_HOSTS || '').trim() || !(c.env.TV_STREAM_ALLOWED_HOSTS || '').trim()) return jsonError(503, 'tv_sources_unconfigured', 'Configure exact TV_ALLOWED_HOSTS and TV_STREAM_ALLOWED_HOSTS hostnames before refreshing playlists.');
    let channels = 0; let failed_playlists = 0;
    for (const source of settings.playlists) {
      try { channels += (await fetchTvPlaylist(source, c.env)).length; }
      catch { failed_playlists += 1; }
    }
    return c.json({ ok: true, channels: Math.min(channels, MAX_TV_CHANNELS), failed_playlists });
  } catch { return storeUnavailable(); }
});


app.get('/api/poster/:provider/:id', () => notImplemented('Poster proxy'));

// Keep API misses JSON-shaped. Non-API paths are delegated to the static asset
// binding so client-side routes continue to work when web/dist is deployed.
app.all('/api/*', (c) => jsonError(404, 'not_found', 'No such endpoint'));
app.notFound(async (c) => {
  if (c.env.ASSETS) return c.env.ASSETS.fetch(c.req.raw);
  return new Response('Frontend assets are not configured. Build web/ and deploy the Worker assets.', { status: 404 });
});
app.onError((error, c) => {
  console.error(JSON.stringify({ request_id: c.get('requestId'), message: error.message }));
  return jsonError(500, 'internal', 'An unexpected server error occurred.');
});

export default app;

export { PlaybackSessionDurableObject, PlaybackSessionRegistryDurableObject } from './playback-session';
