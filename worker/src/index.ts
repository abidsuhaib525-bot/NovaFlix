import { Hono } from 'hono';
import { cors } from 'hono/cors';

type StoredValue = string | ArrayBuffer;

interface KVNamespaceLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: StoredValue, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

interface Env {
  ASSETS?: { fetch(request: Request): Promise<Response> };
  NOVAFLIX_KV?: KVNamespaceLike;
  MEDIA_WORKER_URL?: string;
  MEDIA_WORKER_TOKEN?: string;
}

type Variables = { requestId: string };
const app = new Hono<{ Bindings: Env; Variables: Variables }>();

const jsonError = (status: 400 | 404 | 500 | 501 | 502 | 503, kind: string, error: string) =>
  new Response(JSON.stringify({ error, kind }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });

const ack = () => ({ ok: true as const });

function requireStore(env: Env): KVNamespaceLike {
  if (!env.NOVAFLIX_KV) throw new Error('NOVAFLIX_KV binding is not configured');
  return env.NOVAFLIX_KV;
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
  return jsonError(503, 'unavailable', 'Persistent storage is not configured. Create a Cloudflare KV namespace and bind it as NOVAFLIX_KV.');
}

function notImplemented(feature: string) {
  return jsonError(501, 'unavailable', `${feature} is not migrated yet. See worker/MIGRATION.md for the remaining integration work.`);
}

app.use('/api/*', cors({
  origin: '*',
  allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization', 'Range'],
  exposeHeaders: ['Content-Length', 'Content-Range', 'Accept-Ranges', 'Content-Type'],
  maxAge: 86400,
}));

app.use('*', async (c, next) => {
  c.set('requestId', crypto.randomUUID());
  await next();
});

app.get('/api/health', (c) => c.json({
  status: 'ok',
  runtime: 'cloudflare-workers',
  storage_configured: Boolean(c.env.NOVAFLIX_KV),
  media_worker_configured: Boolean(c.env.MEDIA_WORKER_URL && c.env.MEDIA_WORKER_TOKEN),
}));

// Provider scraping, catalog aggregation, and stream resolution are deliberately
// not faked. They depend on the Rust provider implementations and need dedicated
// ports/adapters before these routes can return production data.
app.get('/api/providers', () => notImplemented('Provider discovery'));
app.post('/api/providers/enabled', () => notImplemented('Provider configuration'));
app.post('/api/providers/bdix/probe', () => notImplemented('BDIX probing'));
app.get('/api/search', () => notImplemented('Search'));
app.get('/api/search/suggest', () => notImplemented('Search suggestions'));
app.get('/api/homepage', () => notImplemented('Homepage catalog'));
app.get('/api/homepage/tabs', () => notImplemented('Homepage tabs'));
app.get('/api/browse/presets', () => notImplemented('Browse presets'));
app.get('/api/browse/all', () => notImplemented('Browse catalog'));
app.get('/api/browse/:preset', () => notImplemented('Browse catalog'));
app.get('/api/details', () => notImplemented('Title details'));
app.get('/api/streams', () => notImplemented('Stream resolution'));
app.get('/api/streams/resolutions', () => notImplemented('Resolution discovery'));
app.get('/api/subtitles', () => notImplemented('Subtitle discovery'));

// History and favourites use KV-backed JSON documents. KV is eventually
// consistent and these read/modify/write operations are not transactional;
// use Durable Objects or D1 before enabling high-concurrency multi-user writes.
app.get('/api/history', async (c) => {
  try { return c.json(await readArray(requireStore(c.env), 'history:v1')); }
  catch { return storeUnavailable(); }
});

app.post('/api/history', async (c) => {
  try {
    const item: unknown = await c.req.json();
    if (!item || typeof item !== 'object') return jsonError(400, 'bad_request', 'History item must be a JSON object.');
    const kv = requireStore(c.env);
    const rows = await readArray<Record<string, unknown>>(kv, 'history:v1');
    const row = item as Record<string, unknown>;
    const identity = (x: Record<string, unknown>) => `${x.provider ?? ''}:${x.subject_id ?? x.id ?? ''}`;
    const next = [row, ...rows.filter((x) => identity(x) !== identity(row))];
    await writeArray(kv, 'history:v1', next);
    return c.json(ack());
  } catch { return storeUnavailable(); }
});

app.post('/api/history/progress', () => notImplemented('Watch-progress reconciliation'));
app.post('/api/history/mark-watched', () => notImplemented('Mark-watched operation'));
app.delete('/api/history/:provider/:subjectId', async (c) => {
  try {
    const kv = requireStore(c.env);
    const provider = c.req.param('provider');
    const subjectId = c.req.param('subjectId');
    const rows = await readArray<Record<string, unknown>>(kv, 'history:v1');
    await writeArray(kv, 'history:v1', rows.filter((x) =>
      !(x.provider === provider && (x.subject_id === subjectId || x.id === subjectId))));
    return c.json(ack());
  } catch { return storeUnavailable(); }
});
app.delete('/api/history', async (c) => {
  try { await requireStore(c.env).delete('history:v1'); return c.json(ack()); }
  catch { return storeUnavailable(); }
});

app.get('/api/favorites', async (c) => {
  try { return c.json(await readArray(requireStore(c.env), 'favorites:v1')); }
  catch { return storeUnavailable(); }
});
app.post('/api/favorites', async (c) => {
  try {
    const item: unknown = await c.req.json();
    if (!item || typeof item !== 'object') return jsonError(400, 'bad_request', 'Favorite item must be a JSON object.');
    const row = item as Record<string, unknown>;
    if (typeof row.provider !== 'string' || typeof row.subject_id !== 'string' || !row.provider || !row.subject_id) {
      return jsonError(400, 'bad_request', 'provider and subject_id are required.');
    }
    const kv = requireStore(c.env);
    const rows = await readArray<Record<string, unknown>>(kv, 'favorites:v1');
    const exists = rows.some((x) => x.provider === row.provider && x.subject_id === row.subject_id);
    const next = exists
      ? rows.filter((x) => !(x.provider === row.provider && x.subject_id === row.subject_id))
      : [row, ...rows];
    await writeArray(kv, 'favorites:v1', next);
    return c.json({ favorite: !exists });
  } catch { return storeUnavailable(); }
});
app.delete('/api/favorites', async (c) => {
  try { await requireStore(c.env).delete('favorites:v1'); return c.json(ack()); }
  catch { return storeUnavailable(); }
});

// Settings are persisted as a single document. The UI can migrate before the
// provider-specific settings schema has been fully ported.
app.get('/api/settings', async (c) => {
  try {
    const raw = await requireStore(c.env).get('settings:v1');
    return c.json(raw ? JSON.parse(raw) : {});
  } catch { return storeUnavailable(); }
});
app.put('/api/settings', async (c) => {
  try {
    const value: unknown = await c.req.json();
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return jsonError(400, 'bad_request', 'Settings must be a JSON object.');
    }
    await requireStore(c.env).put('settings:v1', JSON.stringify(value));
    return c.json(value);
  } catch { return storeUnavailable(); }
});
app.post('/api/cache/clear', () => notImplemented('Provider and poster cache invalidation'));

app.get('/api/downloads', () => notImplemented('Download queue'));
app.post('/api/downloads', () => notImplemented('Download queue'));
app.delete('/api/downloads', () => notImplemented('Download queue'));
app.get('/api/downloads/direct', () => notImplemented('Direct media download'));
app.get('/api/downloads/stream', () => notImplemented('Download progress stream'));
app.get('/api/downloads/:id/file', () => notImplemented('Saved download retrieval'));
app.post('/api/downloads/:id/pause', () => notImplemented('Download pause'));
app.post('/api/downloads/:id/resume', () => notImplemented('Download resume'));
app.post('/api/downloads/:id/cancel', () => notImplemented('Download cancellation'));
app.delete('/api/downloads/:id', () => notImplemented('Download deletion'));

app.post('/api/playback/session', () => notImplemented('Playback session creation'));
app.get('/api/playback/:sid/*', () => notImplemented('Manifest and segment proxy'));

app.get('/api/tv/playlists', () => notImplemented('IPTV playlist management'));
app.post('/api/tv/playlists', () => notImplemented('IPTV playlist management'));
app.delete('/api/tv/playlists/:index', () => notImplemented('IPTV playlist management'));
app.get('/api/tv/channels', () => notImplemented('IPTV channel parsing'));
app.get('/api/tv/stream', () => notImplemented('IPTV stream proxy'));
app.options('/api/tv/stream', () => new Response(null, { status: 204 }));
app.post('/api/tv/refresh', () => notImplemented('IPTV refresh'));

app.get('/api/addons', () => notImplemented('Stremio addon management'));
app.post('/api/addons', () => notImplemented('Stremio addon management'));
app.get('/api/addons/catalog', () => notImplemented('Stremio addon catalog'));
app.delete('/api/addons/:index', () => notImplemented('Stremio addon management'));
app.post('/api/addons/:index/toggle', () => notImplemented('Stremio addon management'));

app.get('/api/poster', () => notImplemented('Poster proxy'));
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
