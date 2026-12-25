import { afterEach, describe, expect, it, vi } from 'vitest';
import app from '../src/index';
import { PlaybackSessionDurableObject, PlaybackSessionRegistryDurableObject } from '../src/playback-session';
import playbackContract from '../../contracts/api/playback-session.json';

function makePlaybackNamespace(allowedHosts = 'media.example.com,captions.example.net') {
  const objects = new Map<string, PlaybackSessionDurableObject>();
  return {
    idFromName: (name: string) => name,
    get: (id: string) => {
      let object = objects.get(id);
      if (!object) {
        const values = new Map<string, unknown>();
        const storage = {
          get: async <T>(key: string) => values.get(key) as T | undefined,
          put: async <T>(key: string, value: T) => { values.set(key, value); },
          delete: async (key: string) => values.delete(key),
          setAlarm: async (_when: number | Date) => undefined,
          deleteAlarm: async () => undefined,
        };
        const state = {
          storage: {
            ...storage,
            transaction: async <T>(closure: (transaction: typeof storage) => Promise<T>) => closure(storage),
          },
        };
        object = new PlaybackSessionDurableObject(state as never, {
          PLAYBACK_ALLOWED_HOSTS: allowedHosts,
        });
        objects.set(id, object);
      }
      return {
        fetch: (input: RequestInfo | URL, init?: RequestInit) =>
          object!.fetch(input instanceof Request ? input : new Request(input, init)),
      };
    },
  };
}

function makePlaybackRegistryNamespace(sessions: ReturnType<typeof makePlaybackNamespace>) {
  const values = new Map<string, unknown>();
  const storage = {
    get: async <T>(key: string) => values.get(key) as T | undefined,
    put: async <T>(key: string, value: T) => { values.set(key, value); },
    delete: async (key: string) => values.delete(key),
    setAlarm: async (_when: number | Date) => undefined,
    deleteAlarm: async () => undefined,
  };
  const state = {
    storage: {
      ...storage,
      transaction: async <T>(closure: (transaction: typeof storage) => Promise<T>) => closure(storage),
    },
  };
  const object = new PlaybackSessionRegistryDurableObject(state as never, {
    PLAYBACK_SESSIONS: sessions,
  });
  return {
    idFromName: (name: string) => name,
    get: (_id: string) => ({
      fetch: (input: RequestInfo | URL, init?: RequestInit) =>
        object.fetch(input instanceof Request ? input : new Request(input, init)),
    }),
  };
}

const env = (allowedHosts?: string) => {
  const hosts = allowedHosts ?? 'media.example.com,captions.example.net';
  const sessions = makePlaybackNamespace(hosts);
  return {
    APP_ENV: 'development',
    ACCESS_AUTH_DISABLED: 'true',
    PLAYBACK_ALLOWED_HOSTS: hosts,
    PLAYBACK_SESSIONS: sessions,
    PLAYBACK_SESSION_REGISTRY: makePlaybackRegistryNamespace(sessions),
  };
};

const sourceBody = {
  provider: 'movie_box',
  url: 'https://media.example.com/master/index.m3u8?sig=abc',
  headers: [['Referer', 'https://media.example.com/'], ['X-Client-Token', 'private-token']],
  subtitle: 'https://captions.example.net/en.vtt',
  subtitles: [{ url: 'https://captions.example.net/ur.vtt', lang: 'ur', label: 'Urdu' }],
  source_label: 'Direct',
  max_height: null,
};

describe('generic playback routes', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('creates a Durable Object session and returns the Rust-compatible response shape without exposing credentials', async () => {
    const response = await app.request('/api/playback/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(sourceBody),
    }, env());
    expect(response.status).toBe(201);
    const body = await response.json() as {
      session_id: string;
      manifest_url: string;
      proxy_base: string;
      source: { provider: string; headers: unknown[]; subtitle: string | null; source_label: string };
    };
    expect(body.session_id).toMatch(/^[a-f0-9]{32}$/);
    expect(body.proxy_base).toContain('/api/playback/' + body.session_id);
    expect(body.manifest_url).toContain('/https/media.example.com/master/index.m3u8?sig=abc');
    expect(body.source).toMatchObject({
      provider: 'moviebox',
      headers: [],
      subtitle: 'https://captions.example.net/en.vtt',
      source_label: 'Direct',
    });
    expect(JSON.stringify(body)).not.toContain('private-token');
  });


  it('matches the shared Rust/frontend playback session contract fixture', async () => {
    const response = await app.request('/api/playback/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(playbackContract.request),
    }, env());
    expect(response.status).toBe(playbackContract.response.status);
    const body = await response.json() as {
      session_id: string;
      manifest_url: string;
      proxy_base: string;
      source: Record<string, unknown>;
    };
    expect(body.session_id).toMatch(/^[a-f0-9]{32}$/);
    expect(body.manifest_url).toContain('/master/index.m3u8?sig=abc');
    expect(body.proxy_base).toContain('/api/playback/' + body.session_id);
    expect(body.source).toEqual(playbackContract.response.source);
  });

  it('fails closed when the playback host allowlist or Durable Object binding is unavailable', async () => {
    const noAllowlist = await app.request('/api/playback/session', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(sourceBody),
    }, { ...env(''), PLAYBACK_ALLOWED_HOSTS: '' });
    expect(noAllowlist.status).toBe(503);

    const noBinding = await app.request('/api/playback/session', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(sourceBody),
    }, { ...env(), PLAYBACK_SESSIONS: undefined });
    expect(noBinding.status).toBe(503);

    const noRegistry = await app.request('/api/playback/session', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(sourceBody),
    }, { ...env(), PLAYBACK_SESSION_REGISTRY: undefined });
    expect(noRegistry.status).toBe(503);
  });

  it('rejects oversized session bodies before parsing or creating a Durable Object record', async () => {
    const response = await app.request('/api/playback/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'x'.repeat(256 * 1024 + 1),
    }, env());
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({ kind: 'bad_request' });
  });

  it('rejects a source outside the owner allowlist', async () => {
    const response = await app.request('/api/playback/session', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...sourceBody, url: 'https://unapproved.example.net/master.m3u8' }),
    }, env());
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ kind: 'bad_request' });
  });

  it('proxies a session manifest through the composed path and rewrite pipeline', async () => {
    const upstream = vi.fn(async () => new Response('#EXTM3U\n#EXTINF:4,\nsegment-1.ts\n', {
      headers: { 'content-type': 'application/vnd.apple.mpegurl' },
    }));
    vi.stubGlobal('fetch', upstream);
    const bindings = env();
    const create = await app.request('/api/playback/session', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(sourceBody),
    }, bindings);
    const created = await create.json() as { manifest_url: string };
    const manifestUrl = new URL(created.manifest_url);
    const response = await app.request(manifestUrl.pathname + manifestUrl.search, {}, bindings);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(
      created.manifest_url.replace('/index.m3u8?sig=abc', '/segment-1.ts'),
    );
    expect(upstream).toHaveBeenCalledOnce();
  });

  it('proxies DASH manifests, applies the quality cap, and registers the legacy subtitle track', async () => {
    const upstream = vi.fn(async () => new Response(
      '<MPD><Period><Representation id="low" height="360"><BaseURL>https://media.example.com/dash/low.mp4</BaseURL></Representation><Representation id="high" height="1080"><BaseURL>https://media.example.com/dash/high.mp4</BaseURL></Representation></Period></MPD>',
      { headers: { 'content-type': 'application/dash+xml' } },
    ));
    vi.stubGlobal('fetch', upstream);
    const bindings = env();
    const create = await app.request('/api/playback/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...sourceBody,
        url: 'https://media.example.com/dash/index.mpd',
        subtitles: [],
        max_height: 480,
      }),
    }, bindings);
    expect(create.status).toBe(201);
    const created = await create.json() as { manifest_url: string };
    const manifestUrl = new URL(created.manifest_url);
    const response = await app.request(manifestUrl.pathname + manifestUrl.search, {}, bindings);
    const textBody = await response.text();
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/dash+xml');
    expect(textBody).toContain('id="low"');
    expect(textBody).not.toContain('id="high"');
    expect(textBody).toContain('/api/playback/');
    expect(textBody).toContain('/sub/https%3A%2F%2Fcaptions.example.net%2Fen.vtt');
  });

  it('caches bounded DASH segments so repeated requests do not refetch upstream', async () => {
    const upstream = vi.fn(async (input: RequestInfo | URL) => {
      const target = String(input);
      if (target.endsWith('/index.mpd')) {
        return new Response(
          '<MPD><Period><Representation id="v1"><BaseURL>https://media.example.com/dash/seg-1.m4s</BaseURL></Representation></Period></MPD>',
          { headers: { 'content-type': 'application/dash+xml', 'content-length': '150' } },
        );
      }
      return new Response('segment-data', {
        headers: { 'content-type': 'video/iso.segment', 'content-length': '12' },
      });
    });
    vi.stubGlobal('fetch', upstream);
    const bindings = env();
    const create = await app.request('/api/playback/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...sourceBody, url: 'https://media.example.com/dash/index.mpd', subtitle: null, subtitles: [] }),
    }, bindings);
    const created = await create.json() as { manifest_url: string };
    const manifestUrl = new URL(created.manifest_url);
    const manifest = await app.request(manifestUrl.pathname, {}, bindings);
    const manifestText = await manifest.text();
    const match = manifestText.match(/\/api\/playback\/[a-f0-9]{32}\/https\/media\.example\.com\/dash\/seg-1\.m4s/);
    expect(match?.[0]).toBeTruthy();
    const segmentPath = match![0];
    const first = await app.request(segmentPath, {}, bindings);
    const second = await app.request(segmentPath, {}, bindings);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(await first.text()).toBe('segment-data');
    expect(await second.text()).toBe('segment-data');
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it('returns 404 for unknown session IDs and does not fetch upstream', async () => {
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    const response = await app.request('/api/playback/00000000000000000000000000000000/https/media.example.com/a.mp4', {}, env());
    expect(response.status).toBe(404);
    expect(upstream).not.toHaveBeenCalled();
  });
});
