import { afterEach, describe, expect, it, vi } from 'vitest';
import app from '../src/index';

const testEnv = () => {
  const values = new Map<string, string>();
  return {
    APP_ENV: 'development', ACCESS_AUTH_DISABLED: 'true', DRAMACHI_AUTHORIZED: 'true',
    NOVAFLIX_KV: {
      get: async (key: string) => values.get(key) ?? null,
      put: async (key: string, value: string | ArrayBuffer) => { values.set(key, String(value)); },
      delete: async (key: string) => { values.delete(key); },
    },
  };
};
const request = (input: RequestInfo | URL, init?: RequestInit, env?: object) => app.request(input, init, { ...testEnv(), ...env });
const TV_SESSION_SECRET = 'test-tv-session-secret-with-at-least-32-characters';
async function makeTvSessionToken(source: string, exp = Math.floor(Date.now() / 1000) + 1800): Promise<string> {
  const payload = btoa(Array.from(new TextEncoder().encode(JSON.stringify({ source, exp })), (byte) => String.fromCharCode(byte)).join(''))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(TV_SESSION_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload)));
  const encodedSignature = btoa(Array.from(signature, (byte) => String.fromCharCode(byte)).join(''))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  return payload + '.' + encodedSignature;
}

async function tvStreamPath(url: string, sessionSource = url): Promise<string> {
  const session = await makeTvSessionToken(sessionSource);
  return '/api/tv/stream?url=' + encodeURIComponent(url) + '&session=' + encodeURIComponent(session);
}

describe('NovaFlix Worker API', () => {
  it('exposes a health endpoint without requiring optional bindings', async () => {
    const response = await app.request('/api/health', {}, {});
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      status: 'ok',
      runtime: 'cloudflare-workers',
      storage_configured: false,
    });
  });

  it('reports media worker readiness only when URL and token are both configured without exposing the token', async () => {
    const missingToken = await request('/api/health', {}, {
      MEDIA_WORKER_URL: 'https://media.internal.example',
    });
    expect(missingToken.status).toBe(200);
    await expect(missingToken.json()).resolves.toMatchObject({ media_worker_configured: false });

    const configured = await request('/api/health', {}, {
      MEDIA_WORKER_URL: 'https://media.internal.example',
      MEDIA_WORKER_TOKEN: 'secret-test-token',
    });
    expect(configured.status).toBe(200);
    const body = await configured.json() as Record<string, unknown>;
    expect(body.media_worker_configured).toBe(true);
    expect(JSON.stringify(body)).not.toContain('secret-test-token');
  });

  it('installs and lists a validated Stremio addon manifest', async () => {
    const env = testEnv();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('https://addons.example/manifest.json');
      expect(init?.redirect).toBe('manual');
      return new Response(JSON.stringify({
        id: 'org.example.addon',
        name: 'Example Catalog',
        version: '1.2.3',
        description: 'A test catalog',
        resources: ['catalog', { name: 'meta' }, { name: 'stream' }],
        types: ['movie', 'series'],
        idPrefixes: ['tt'],
        catalogs: [{ type: 'movie', id: 'popular' }],
      }), { headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const installed = await request('/api/addons', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ manifest_url: 'stremio://addons.example' }),
    }, env);
    expect(installed.status).toBe(200);
    await expect(installed.json()).resolves.toMatchObject({
      manifest_url: 'https://addons.example/manifest.json',
      name: 'Example Catalog',
      enabled: true,
      provides_catalog: true,
      provides_meta: true,
      provides_stream: true,
      id_prefixes: ['tt'],
      types: ['movie', 'series'],
    });
    const listed = await request('/api/addons', {}, env);
    expect(listed.status).toBe(200);
    await expect(listed.json()).resolves.toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('searches enabled Stremio addons and maps movie and series metadata into catalog items', async () => {
    const env = testEnv();
    await env.NOVAFLIX_KV.put('settings:v1', JSON.stringify({ addons_enabled: true }));
    await env.NOVAFLIX_KV.put('addons:v1', JSON.stringify([{
      manifest_url: 'https://search-addon.example/base/manifest.json',
      name: 'Search Addon',
      version: '1.0.0',
      description: null,
      enabled: true,
      provides_catalog: true,
      provides_meta: false,
      provides_stream: false,
      id_prefixes: [],
      types: ['movie', 'series'],
    }]));
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      expect(url).toContain('/catalog/');
      expect(url).toContain('/top/search=hello%20world.json');
      expect(init?.redirect).toBe('manual');
      if (url.includes('/catalog/movie/')) {
        return new Response(JSON.stringify({ metas: [
          { id: 'tt100', type: 'movie', name: 'Example Film', releaseInfo: '2024-01-01', poster: 'https://images.example.com/film.jpg' },
          { id: 'bad-type', type: 'series', name: 'Wrong Type' },
          { id: 'tt101', type: 'movie', title: 'Duplicate Film', year: 2023 },
        ] }), { headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ items: [
        { id: 'tt200', type: 'series', name: 'Example Series', year: 2021, cover: 'https://images.example.com/series.jpg' },
        { id: 'tt100', type: 'movie', name: 'Duplicate Across Types' },
      ] }), { headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const response = await request('/api/search?provider=addons&q=hello%20world', {}, env);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual([
      {
        id: { provider: 'addons', value: 'movie:tt100' },
        title: 'Example Film',
        media_type: 'movie',
        year: '2024',
        poster_url: 'https://images.example.com/film.jpg',
        season_count: null,
      },
      {
        id: { provider: 'addons', value: 'movie:tt101' },
        title: 'Duplicate Film',
        media_type: 'movie',
        year: '2023',
        poster_url: null,
        season_count: null,
      },
      {
        id: { provider: 'addons', value: 'series:tt200' },
        title: 'Example Series',
        media_type: 'series',
        year: '2021',
        poster_url: 'https://images.example.com/series.jpg',
        season_count: null,
      },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('returns no addon search results without making upstream requests when the provider has no search catalogs', async () => {
    const env = testEnv();
    await env.NOVAFLIX_KV.put('settings:v1', JSON.stringify({ addons_enabled: true }));
    await env.NOVAFLIX_KV.put('addons:v1', JSON.stringify([{
      manifest_url: 'https://metadata-only.example/manifest.json',
      name: 'Metadata Only',
      version: null,
      description: null,
      enabled: true,
      provides_catalog: false,
      provides_meta: false,
      provides_stream: true,
      id_prefixes: [],
      types: [],
    }]));
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const response = await request('/api/search?provider=addons&q=anything', {}, env);
    expect(response.status).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('proxies Stremio stream discovery and maps safe direct streams to frontend releases', async () => {
    const env = testEnv();
    await env.NOVAFLIX_KV.put('settings:v1', JSON.stringify({ addons_enabled: true }));
    await env.NOVAFLIX_KV.put('addons:v1', JSON.stringify([{
      manifest_url: 'https://streams.example/base/manifest.json',
      name: 'Stream Addon',
      version: '1.0.0',
      description: null,
      enabled: true,
      provides_catalog: false,
      provides_meta: false,
      provides_stream: true,
      id_prefixes: ['tt'],
      types: ['series'],
    }]));
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('https://streams.example/base/stream/series/tt123%3A2%3A4.json');
      expect(init?.redirect).toBe('manual');
      expect(init?.signal).toBeDefined();
      return new Response(JSON.stringify({ streams: [
        {
          name: 'Stream Addon 1080p',
          title: 'Example.Series.S02E04.1080p.WEB-DL.HEVC.mkv',
          description: '💾 2.5 GB English',
          url: 'https://cdn.streams.example.com/video.m3u8',
          behaviorHints: {
            videoSize: 2684354560,
            headers: { 'User-Agent': 'NovaFlix Test', Referer: 'https://streams.example/', Cookie: 'must-not-pass' },
          },
        },
        { name: 'Unsafe HTTP', url: 'http://cdn.streams.example.com/video.mp4' },
        { name: 'Not web ready', url: 'https://cdn.streams.example.com/torrent', behaviorHints: { notWebReady: true } },
        { name: 'Unsafe local', url: 'https://localhost/private.mp4' },
      ] }), { headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const response = await request('/api/streams?provider=addons&id=' +
      encodeURIComponent('series:tt123') + '&season=2&episode=4', {}, env);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual([{
      provider: 'addons',
      filename: 'Example.Series.S02E04.1080p.WEB-DL.HEVC.mkv',
      quality: '1080p',
      codec: 'HEVC/x265',
      language: 'English',
      size_bytes: 2684354560,
      season: 2,
      episode: 4,
      mirrors: [{
        label: 'Stream Addon · Stream Addon 1080p',
        resolver_url: 'https://cdn.streams.example.com/video.m3u8',
        headers: [['user-agent', 'NovaFlix Test'], ['referer', 'https://streams.example/']],
        direct_file: true,
      }],
      resource_id: null,
    }]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not fetch streams when addons are disabled or no stream-capable addon matches', async () => {
    const env = testEnv();
    await env.NOVAFLIX_KV.put('addons:v1', JSON.stringify([{
      manifest_url: 'https://streams.example/manifest.json',
      name: 'Catalog Only',
      version: null,
      description: null,
      enabled: true,
      provides_catalog: true,
      provides_meta: true,
      provides_stream: false,
      id_prefixes: ['tt'],
      types: ['movie'],
    }]));
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const disabled = await request('/api/streams?provider=addons&id=movie%3Att123', {}, env);
    expect(disabled.status).toBe(403);
    await env.NOVAFLIX_KV.put('settings:v1', JSON.stringify({ addons_enabled: true }));
    const unsupported = await request('/api/streams?provider=addons&id=movie%3Att123', {}, env);
    expect(unsupported.status).toBe(200);
    await expect(unsupported.json()).resolves.toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects invalid addon stream episode parameters before fetching upstream', async () => {
    const env = testEnv();
    await env.NOVAFLIX_KV.put('settings:v1', JSON.stringify({ addons_enabled: true }));
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const partialEpisode = await request('/api/streams?provider=addons&id=series%3Att123&season=2', {}, env);
    expect(partialEpisode.status).toBe(400);
    const movieEpisode = await request('/api/streams?provider=addons&id=movie%3Att123&season=1&episode=1', {}, env);
    expect(movieEpisode.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('proxies bounded catalogs only for installed enabled addons and maps Stremio metas to frontend items', async () => {
    const env = testEnv();
    await env.NOVAFLIX_KV.put('settings:v1', JSON.stringify({ addons_enabled: true }));
    await env.NOVAFLIX_KV.put('addons:v1', JSON.stringify([{
      manifest_url: 'https://addons.example/base/manifest.json',
      name: 'Example Catalog',
      version: '1.0.0',
      description: null,
      enabled: true,
      provides_catalog: true,
      provides_meta: true,
      provides_stream: false,
      id_prefixes: [],
      types: ['movie', 'series'],
    }]));
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('https://addons.example/base/catalog/movie/top.json');
      expect(init?.redirect).toBe('manual');
      expect(init?.signal).toBeDefined();
      return new Response(JSON.stringify({ metas: [
        { id: 'tt1234567', type: 'movie', name: 'Example Film', releaseInfo: '2024-10-01', poster: 'https://img.example/poster.jpg' },
        { id: 'tt7654321', type: 'movie', title: 'Second Film', year: 2020, cover: 'https://img.example/cover.jpg' },
        { id: 'tt-series', type: 'series', name: 'Wrong media type' },
        { id: '', type: 'movie', name: 'Invalid row' },
      ] }), { headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const response = await request('/api/addons/catalog?manifest=' +
      encodeURIComponent('https://addons.example/base/manifest.json') + '&type=movie&id=top', {}, env);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual([
      {
        id: { provider: 'addons', value: 'movie:tt1234567' },
        title: 'Example Film',
        media_type: 'movie',
        year: '2024',
        poster_url: 'https://img.example/poster.jpg',
        season_count: null,
      },
      {
        id: { provider: 'addons', value: 'movie:tt7654321' },
        title: 'Second Film',
        media_type: 'movie',
        year: '2020',
        poster_url: 'https://img.example/cover.jpg',
        season_count: null,
      },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects disabled addons and does not follow catalog redirects', async () => {
    const env = testEnv();
    await env.NOVAFLIX_KV.put('settings:v1', JSON.stringify({ addons_enabled: true }));
    await env.NOVAFLIX_KV.put('addons:v1', JSON.stringify([{
      manifest_url: 'https://addons.example/manifest.json',
      name: 'Disabled Catalog',
      version: null,
      description: null,
      enabled: false,
      provides_catalog: true,
      provides_meta: false,
      provides_stream: false,
      id_prefixes: [],
      types: ['movie'],
    }]));
    const fetchMock = vi.fn(async () => new Response(null, {
      status: 302,
      headers: { location: 'http://127.0.0.1/private' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const disabled = await request('/api/addons/catalog?manifest=' +
      encodeURIComponent('https://addons.example/manifest.json') + '&type=movie&id=top', {}, env);
    expect(disabled.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();

    await env.NOVAFLIX_KV.put('addons:v1', JSON.stringify([{
      manifest_url: 'https://addons.example/manifest.json',
      name: 'Enabled Catalog',
      version: null,
      description: null,
      enabled: true,
      provides_catalog: true,
      provides_meta: false,
      provides_stream: false,
      id_prefixes: [],
      types: ['movie'],
    }]));
    const redirected = await request('/api/addons/catalog?manifest=' +
      encodeURIComponent('https://addons.example/manifest.json') + '&type=movie&id=top', {}, env);
    expect(redirected.status).toBe(502);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects addon catalog type mismatches and cancels oversized upstream bodies', async () => {
    const env = testEnv();
    await env.NOVAFLIX_KV.put('settings:v1', JSON.stringify({ addons_enabled: true }));
    const addon = {
      manifest_url: 'https://addons.example/manifest.json',
      name: 'Movies Only',
      version: null,
      description: null,
      enabled: true,
      provides_catalog: true,
      provides_meta: false,
      provides_stream: false,
      id_prefixes: [],
      types: ['movie'],
    };
    await env.NOVAFLIX_KV.put('addons:v1', JSON.stringify([addon]));
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const wrongType = await request('/api/addons/catalog?manifest=' +
      encodeURIComponent(addon.manifest_url) + '&type=series&id=top', {}, env);
    expect(wrongType.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();

    const cancelBody = vi.fn();
    const oversizedBody = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array([1])); },
      cancel: cancelBody,
    });
    fetchMock.mockResolvedValueOnce(new Response(oversizedBody, {
      headers: { 'content-length': String(1024 * 1024 + 1) },
    }));
    const oversized = await request('/api/addons/catalog?manifest=' +
      encodeURIComponent(addon.manifest_url) + '&type=movie&id=top', {}, env);
    expect(oversized.status).toBe(502);
    expect(cancelBody).toHaveBeenCalledTimes(1);
  });

  it('caps addon catalog items and accepts the items response shape', async () => {
    const env = testEnv();
    await env.NOVAFLIX_KV.put('settings:v1', JSON.stringify({ addons_enabled: true }));
    const addon = {
      manifest_url: 'https://addons.example/manifest.json',
      name: 'Example Catalog',
      version: null,
      description: null,
      enabled: true,
      provides_catalog: true,
      provides_meta: false,
      provides_stream: false,
      id_prefixes: [],
      types: ['movie'],
    };
    await env.NOVAFLIX_KV.put('addons:v1', JSON.stringify([addon]));
    const metas = Array.from({ length: 105 }, (_, index) => ({
      id: `tt${index}`,
      type: 'movie',
      name: `Film ${index}`,
    }));
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ items: metas }))));
    const response = await request('/api/addons/catalog?manifest=' +
      encodeURIComponent(addon.manifest_url) + '&type=movie&id=top', {}, env);
    expect(response.status).toBe(200);
    const items = await response.json() as unknown[];
    expect(items).toHaveLength(100);
    expect(items[0]).toMatchObject({
      id: { provider: 'addons', value: 'movie:tt0' },
      title: 'Film 0',
      media_type: 'movie',
    });
    expect(items[99]).toMatchObject({
      id: { provider: 'addons', value: 'movie:tt99' },
    });
  });

  it('blocks addon catalogs when the global addon setting is disabled', async () => {
    const env = testEnv();
    await env.NOVAFLIX_KV.put('addons:v1', JSON.stringify([{
      manifest_url: 'https://addons.example/manifest.json',
      name: 'Enabled Addon',
      version: null,
      description: null,
      enabled: true,
      provides_catalog: true,
      provides_meta: false,
      provides_stream: false,
      id_prefixes: [],
      types: ['movie'],
    }]));
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const response = await request('/api/addons/catalog?manifest=' +
      encodeURIComponent('https://addons.example/manifest.json') + '&type=movie&id=top', {}, env);
    expect(response.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('proxies bounded Stremio metadata and maps series details to the frontend contract', async () => {
    const env = testEnv();
    await env.NOVAFLIX_KV.put('settings:v1', JSON.stringify({ addons_enabled: true }));
    await env.NOVAFLIX_KV.put('addons:v1', JSON.stringify([{
      manifest_url: 'https://addons.example/base/manifest.json',
      name: 'Metadata Addon',
      version: '1.0.0',
      description: null,
      enabled: true,
      provides_catalog: false,
      provides_meta: true,
      provides_stream: false,
      id_prefixes: ['tt'],
      types: ['movie', 'series'],
    }]));
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('https://addons.example/base/meta/series/tt123.json');
      expect(init?.redirect).toBe('manual');
      expect(init?.signal).toBeDefined();
      return new Response(JSON.stringify({ meta: {
        id: 'tt123',
        type: 'series',
        name: 'Example Series',
        releaseInfo: '2022-01-01',
        poster: 'https://img.example/poster.jpg',
        description: 'A series description',
        imdbRating: '8.1',
        runtime: '45m',
        genres: ['Drama', 'Mystery'],
        director: ['Director One'],
        cast: ['Actor One', 'Actor Two'],
        videos: [
          { season: '1', episode: '2', title: 'Second Episode', overview: 'Episode summary' },
          { season: 1, number: 1, name: 'Pilot' },
        ],
      } }), { headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const response = await request('/api/details?provider=addons&id=' +
      encodeURIComponent('series:tt123'), {}, env);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      id: { provider: 'addons', value: 'series:tt123' },
      title: 'Example Series',
      media_type: 'series',
      year: '2022',
      description: 'A series description',
      tagline: null,
      imdb_rating: '8.1',
      director: 'Director One',
      stars: 'Actor One, Actor Two',
      prints: null,
      audios: null,
      poster_url: 'https://img.example/poster.jpg',
      duration: '45m',
      genres: ['Drama', 'Mystery'],
      seasons: [{
        number: 1,
        episodes: [
          { season: 1, number: 1, title: 'Pilot', overview: null },
          { season: 1, number: 2, title: 'Second Episode', overview: 'Episode summary' },
        ],
      }],
      dubs: [],
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects addon metadata when addons are disabled or the ID prefix is unsupported', async () => {
    const env = testEnv();
    await env.NOVAFLIX_KV.put('addons:v1', JSON.stringify([{
      manifest_url: 'https://addons.example/manifest.json',
      name: 'Metadata Addon',
      version: null,
      description: null,
      enabled: true,
      provides_catalog: false,
      provides_meta: true,
      provides_stream: false,
      id_prefixes: ['tt'],
      types: ['movie'],
    }]));
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const disabled = await request('/api/details?provider=addons&id=movie%3Att123', {}, env);
    expect(disabled.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();

    await env.NOVAFLIX_KV.put('settings:v1', JSON.stringify({ addons_enabled: true }));
    const unsupported = await request('/api/details?provider=addons&id=movie%3Aother123', {}, env);
    expect(unsupported.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not follow addon manifest redirects', async () => {
    const env = testEnv();
    const fetchMock = vi.fn(async () => new Response(null, {
      status: 302,
      headers: { location: 'http://127.0.0.1/private' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const response = await request('/api/addons', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ manifest_url: 'https://addons.example/manifest.json' }),
    }, env);
    expect(response.status).toBe(502);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects unsafe addon manifest URLs before making an upstream request', async () => {
    const env = testEnv();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    for (const manifest_url of [
      'http://127.0.0.1:8080/manifest.json',
      'https://localhost./manifest.json',
      'https://user:password@addons.example/manifest.json',
      'https://addons.example:8443/manifest.json',
    ]) {
      const response = await request('/api/addons', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ manifest_url }),
      }, env);
      expect(response.status).toBe(400);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('toggles and removes installed addons with index validation', async () => {
    const env = testEnv();
    await env.NOVAFLIX_KV.put('addons:v1', JSON.stringify([{
      manifest_url: 'https://addons.example/manifest.json',
      name: 'Example',
      version: null,
      description: null,
      enabled: true,
      provides_catalog: true,
      provides_meta: false,
      provides_stream: false,
      id_prefixes: [],
      types: ['movie'],
    }]));
    const toggled = await request('/api/addons/0/toggle', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    }, env);
    expect(toggled.status).toBe(200);
    await expect(toggled.json()).resolves.toEqual({ ok: true });
    const afterToggle = await request('/api/addons', {}, env);
    await expect(afterToggle.json()).resolves.toMatchObject([{ enabled: false }]);

    const removed = await request('/api/addons/0', { method: 'DELETE' }, env);
    expect(removed.status).toBe(200);
    const afterRemove = await request('/api/addons', {}, env);
    await expect(afterRemove.json()).resolves.toEqual([]);
    const missing = await request('/api/addons/0', { method: 'DELETE' }, env);
    expect(missing.status).toBe(404);
  });

  it('allows CORS only for the configured frontend origin', async () => {
    const allowed = await request('/api/health', {
      headers: { origin: 'https://app.example.com' },
    }, { APP_ORIGIN: 'https://app.example.com' });
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get('access-control-allow-origin')).toBe('https://app.example.com');

    const rejected = await request('/api/health', {
      headers: { origin: 'https://attacker.example' },
    }, { APP_ORIGIN: 'https://app.example.com' });
    expect(rejected.status).toBe(200);
    expect(rejected.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('fails closed when Cloudflare Access configuration is missing', async () => {
    const response = await app.request('/api/providers', {}, {});
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ kind: 'auth_unconfigured' });
  });

  it('fails closed when the owner email allowlist is missing', async () => {
    const response = await app.request('/api/providers', {}, {
      CF_ACCESS_ISSUER: 'https://example.cloudflareaccess.com',
      CF_ACCESS_AUD: 'expected-audience',
    });
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ kind: 'auth_unconfigured' });
  });

  it('rejects protected API requests without a Cloudflare Access assertion', async () => {
    const response = await app.request('/api/providers', {}, {
      CF_ACCESS_ISSUER: 'https://example.cloudflareaccess.com',
      CF_ACCESS_AUD: 'expected-audience',
      CF_ACCESS_ALLOWED_EMAILS: 'owner@example.com',
    });
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({ kind: 'unauthorized' });
  });

  it('keeps API errors compatible with the frontend error contract', async () => {
    const response = await request('/api/unknown');
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      kind: 'not_found',
      error: 'No such endpoint',
    });
  });

  it('returns an empty suggestion list for a blank query', async () => {
    const response = await request('/api/search/suggest?q=%20%20');
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual([]);
  });

  it('does not claim provider-backed suggestions are implemented', async () => {
    const response = await request('/api/search/suggest?q=example');
    expect(response.status).toBe(501);
    await expect(response.json()).resolves.toMatchObject({ kind: 'unavailable' });
  });

  it('returns the safe homepage tab contract without exposing mature tabs', async () => {
    const response = await request('/api/homepage/tabs');
    expect(response.status).toBe(200);
    const tabs = await response.json() as Array<{ id: string; mature: boolean }>;
    expect(tabs.length).toBe(9);
    expect(tabs.every((tab) => tab.mature === false)).toBe(true);
    expect(tabs.some((tab) => tab.id === '9')).toBe(false);
  });

  it('returns browse presets matching the frontend contract', async () => {
    const response = await request('/api/browse/presets');
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual([
      { key: 'trending', label: 'Trending', metric: 'trending', sources: ['1', '5', '7'] },
      { key: 'top_rated_all_time', label: 'Top Rated', metric: 'rating', sources: ['1', '2', '5', '19'] },
      { key: 'top_rated_recent', label: 'Top Rated This Month', metric: 'recent_rating', sources: ['1', '2', '18'] },
      { key: 'most_watched', label: 'Most Watched', metric: 'popularity', sources: ['1', '5', '20'] },
    ]);
  });

  it('keeps homepage catalogue requests explicitly unavailable until a real source is ported', async () => {
    const response = await request('/api/homepage?tab_id=1&page=1');
    expect(response.status).toBe(501);
    await expect(response.json()).resolves.toMatchObject({
      kind: 'unavailable',
      error: expect.stringContaining('Homepage catalog'),
    });
  });

  it('does not fabricate browse rankings without upstream ranking metrics', async () => {
    const all = await request('/api/browse/all');
    expect(all.status).toBe(501);
    await expect(all.json()).resolves.toMatchObject({ kind: 'unavailable' });

    const single = await request('/api/browse/trending');
    expect(single.status).toBe(501);
    await expect(single.json()).resolves.toMatchObject({ kind: 'unavailable' });
  });

  it('does not pretend native provider work has been migrated', async () => {
    const response = await request('/api/search?provider=moviebox&q=test');
    expect(response.status).toBe(501);
    await expect(response.json()).resolves.toMatchObject({ kind: 'unavailable' });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('maps Dramachi search responses to the shared catalog contract', async () => {
    const upstream = vi.fn(async (_input: RequestInfo | URL) => new Response(JSON.stringify({
      data: [
        { id: 'film-7', title: 'Example Film', content: 'movies', year: '2024', thumb: 'film.jpg' },
        { id: 'series-8', title: 'Example Series', content: 'tv', year: '2023', thumb: 'series.jpg' },
        { title: 'Missing ID' },
      ],
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', upstream);
    const response = await request('/api/search?provider=dramachi&q=example&page=2');
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual([
      {
        id: { provider: 'dramachi', value: 'film-7' },
        title: 'Example Film',
        media_type: 'movie',
        year: '2024',
        poster_url: 'https://static.nodeobjects.com/thumbnail/film.jpg',
        season_count: null,
      },
      {
        id: { provider: 'dramachi', value: 'series-8' },
        title: 'Example Series',
        media_type: 'series',
        year: '2023',
        poster_url: 'https://static.nodeobjects.com/thumbnail/series.jpg',
        season_count: null,
      },
    ]);
    expect(upstream).toHaveBeenCalledOnce();
    const requestedUrl = new URL(String(upstream.mock.calls[0]?.[0]));
    expect(requestedUrl.searchParams.get('interface')).toBe('search');
    expect(requestedUrl.searchParams.get('q')).toBe('example');
    expect(requestedUrl.searchParams.get('page')).toBe('2');
  });


  it('maps Dramachi title details and episode lists to the shared media contract', async () => {
    const upstream = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.searchParams.get('interface') === 'title_v2') {
        return new Response(JSON.stringify({
          album: [{ title: 'Example Series', content: 'tv', year: '2022', storyline: 'A story', director: 'Director', genres: 'Drama, Mystery', thumb: 'poster.jpg' }],
          cast: [{ name: 'Actor One' }, { name: 'Actor Two' }],
          seasons: {
            'Season 02': { versions: [{ version_name: 'English Dub', rip: 'rip-two' }] },
            'Season 01': { versions: [{ version_name: 'Original', rip: 'rip-one' }] },
          },
        }), { status: 200 });
      }
      if (url.searchParams.get('interface') === 'eplist') {
        const rip = url.searchParams.get('season');
        return new Response(JSON.stringify({
          episode_list: rip === 'rip-one'
            ? [{ f_title: 'Example S01E02 1080p', fid: 'a' }, { f_title: 'Example S01E01 720p', fid: 'b' }]
            : [{ f_title: 'Example S02E01 DUB', fid: 'c' }],
        }), { status: 200 });
      }
      throw new Error('Unexpected Dramachi request');
    });
    vi.stubGlobal('fetch', upstream);
    const response = await request('/api/details?provider=dramachi&id=title-9');
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      id: { provider: 'dramachi', value: 'title-9' },
      title: 'Example Series',
      media_type: 'series',
      year: '2022',
      description: 'A story',
      director: 'Director',
      stars: 'Actor One, Actor Two',
      genres: ['Drama', 'Mystery'],
      seasons: [
        { number: 1, episodes: [
          { season: 1, number: 1, title: 'Example S01E01', overview: null },
          { season: 1, number: 2, title: 'Example S01E02', overview: null },
        ] },
        { number: 2, episodes: [
          { season: 2, number: 1, title: 'Example S02E01', overview: null },
        ] },
      ],
      dubs: [
        { subject_id: 'title-9::rip-one', language: 'Original', label: 'Season 01: Original' },
        { subject_id: 'title-9::rip-two', language: 'English Dub', label: 'Season 02: English Dub' },
      ],
    });
    expect(upstream).toHaveBeenCalledTimes(3);
  });


  it('proxies only approved poster images with a bounded response size', async () => {
    const upstream = vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { 'content-type': 'image/webp', 'content-length': '3' },
    }));
    vi.stubGlobal('fetch', upstream);
    const response = await request('/api/poster?url=' + encodeURIComponent('https://static.nodeobjects.com/thumbnail/poster.webp'));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/webp');
    expect(response.headers.get('cache-control')).toContain('max-age=86400');
    expect(Array.from(new Uint8Array(await response.arrayBuffer()))).toEqual([1, 2, 3]);
    expect(upstream).toHaveBeenCalledOnce();
  });

  it('rejects unapproved poster hosts without making an upstream request', async () => {
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    const response = await request('/api/poster?url=' + encodeURIComponent('https://example.com/poster.jpg'));
    expect(response.status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('keeps Dramachi unavailable until the owner explicitly authorizes the source', async () => {
    const env = { DRAMACHI_AUTHORIZED: undefined, NOVAFLIX_KV: { get: async () => null, put: async () => undefined, delete: async () => undefined } };
    const providers = await request('/api/providers', {}, env);
    const rows = await providers.json() as Array<{ kind: string; available: boolean; enabled: boolean }>;
    expect(rows.find((row) => row.kind === 'dramachi')).toMatchObject({ available: false, enabled: false });

    const search = await request('/api/search?provider=dramachi&q=example', {}, env);
    expect(search.status).toBe(503);
    await expect(search.json()).resolves.toMatchObject({ kind: 'source_not_authorized' });

    const details = await request('/api/details?provider=dramachi&id=title-1', {}, env);
    expect(details.status).toBe(503);
    await expect(details.json()).resolves.toMatchObject({ kind: 'source_not_authorized' });

    const enabled = await request('/api/providers/enabled', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'dramachi', enabled: true }),
    }, env);
    expect(enabled.status).toBe(400);
  });

  it('allows safe settings edits while every media provider remains disabled', async () => {
    const response = await request('/api/settings', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ active_provider: 'dramachi', dramachi_enabled: false, active_theme: 'dark' }),
    }, {
      DRAMACHI_AUTHORIZED: undefined,
      NOVAFLIX_KV: { get: async () => null, put: async () => undefined, delete: async () => undefined },
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ active_provider: 'dramachi', dramachi_enabled: false, active_theme: 'dark' });
  });

  it('respects the stored provider-enabled setting after authorization', async () => {
    const response = await request('/api/search?provider=dramachi&q=example', {}, {
      NOVAFLIX_KV: {
        get: async (key: string) => key === 'settings:v1' ? JSON.stringify({ dramachi_enabled: false }) : null,
        put: async () => undefined,
        delete: async () => undefined,
      },
    });
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ kind: 'provider_disabled' });
  });

  it('validates provider and pagination on search requests', async () => {
    expect((await request('/api/search?q=test')).status).toBe(400);
    expect((await request('/api/search?provider=dramachi&q=test&page=0')).status).toBe(400);
  });

  it('accepts the frontend WatchHistoryItem shape for mark-watched', async () => {
    const values = new Map<string, string>();
    const env = {
      NOVAFLIX_KV: {
        get: async (key: string) => values.get(key) ?? null,
        put: async (key: string, value: string | ArrayBuffer) => { values.set(key, String(value)); },
        delete: async (key: string) => { values.delete(key); },
      },
    };
    const response = await request('/api/history/mark-watched', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'moviebox',
        subject_id: 'title-1',
        title: 'Example',
        season: 1,
        episode: 2,
        progress_seconds: 1450,
        duration_seconds: 1800,
        completed: true,
      }),
    }, env);
    expect(response.status).toBe(200);
    const rows = JSON.parse(values.get('history:v1') ?? '[]') as Array<Record<string, unknown>>;
    expect(rows[0]).toMatchObject({
      provider: 'moviebox',
      subject_id: 'title-1',
      progress_seconds: 1800,
      duration_seconds: 1800,
      completed: true,
    });
  });

  it('marks a title watched when duration is unknown without inventing a playhead', async () => {
    const values = new Map<string, string>();
    const env = { NOVAFLIX_KV: {
      get: async (key: string) => values.get(key) ?? null,
      put: async (key: string, value: string | ArrayBuffer) => { values.set(key, String(value)); },
      delete: async (key: string) => { values.delete(key); },
    } };
    const response = await request('/api/history/mark-watched', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'dramachi',
        subject_id: 'unknown-duration',
        title: 'Unknown Duration',
        season: 0,
        episode: 0,
        position: 450,
        duration: null,
        stype: 1,
        stream_filename: 'release.mkv',
      }),
    }, env);
    expect(response.status).toBe(200);
    const rows = JSON.parse(values.get('history:v1') ?? '[]') as Array<Record<string, unknown>>;
    expect(rows[0]).toMatchObject({
      provider: 'dramachi',
      subject_id: 'unknown-duration',
      stype: 1,
      progress_seconds: 0,
      duration_seconds: null,
      completed: true,
      stream_filename: 'release.mkv',
    });
  });

  it('preserves cover art and rejects rapid backwards progress updates', async () => {
    const values = new Map<string, string>();
    const env = { NOVAFLIX_KV: {
      get: async (key: string) => values.get(key) ?? null,
      put: async (key: string, value: string | ArrayBuffer) => { values.set(key, String(value)); },
      delete: async (key: string) => { values.delete(key); },
    } };
    const send = (position: number, cover_url?: string) => request('/api/history/progress', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'dramachi', subject_id: 'series-1', season: 1, episode: 4,
        position, duration: 900, ...(cover_url ? { cover_url } : {}),
      }),
    }, env);
    expect((await send(420, 'https://images.example/cover.jpg')).status).toBe(200);
    expect((await send(120)).status).toBe(200);
    const rows = JSON.parse(values.get('history:v1') ?? '[]') as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      progress_seconds: 420,
      cover_url: 'https://images.example/cover.jpg',
      season: 1,
      episode: 4,
    });
  });

  it('matches Rust handling of future-dated history when progress moves backwards', async () => {
    const values = new Map<string, string>();
    const env = { NOVAFLIX_KV: {
      get: async (key: string) => values.get(key) ?? null,
      put: async (key: string, value: string | ArrayBuffer) => { values.set(key, String(value)); },
      delete: async (key: string) => { values.delete(key); },
    } };
    const futureTimestamp = Math.floor(Date.now() / 1000) + 120;
    const seeded = await request('/api/history', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'dramachi', subject_id: 'future-series', season: 1, episode: 2,
        timestamp: futureTimestamp, progress_seconds: 420, duration_seconds: 900,
      }),
    }, env);
    expect(seeded.status).toBe(200);

    const progress = await request('/api/history/progress', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'dramachi', subject_id: 'future-series', season: 1, episode: 2,
        position: 120, duration: 900,
      }),
    }, env);
    expect(progress.status).toBe(200);
    const rows = JSON.parse(values.get('history:v1') ?? '[]') as Array<Record<string, unknown>>;
    expect(rows[0]).toMatchObject({ progress_seconds: 420, timestamp: futureTimestamp });
  });

  it('caps history at the 100 most recent titles', async () => {
    const values = new Map<string, string>();
    const env = { NOVAFLIX_KV: {
      get: async (key: string) => values.get(key) ?? null,
      put: async (key: string, value: string | ArrayBuffer) => { values.set(key, String(value)); },
      delete: async (key: string) => { values.delete(key); },
    } };
    for (let i = 0; i < 105; i++) {
      await request('/api/history', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider: 'dramachi', subject_id: `title-${i}`, timestamp: i + 1 }),
      }, env);
    }
    const rows = JSON.parse(values.get('history:v1') ?? '[]') as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(100);
    expect(rows[0]?.subject_id).toBe('title-104');
    expect(rows.at(-1)?.subject_id).toBe('title-5');
  });

  it('returns 400 for malformed progress JSON instead of a storage error', async () => {
    const response = await request('/api/history/progress', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not-json',
    }, {
      NOVAFLIX_KV: {
        get: async () => null,
        put: async () => undefined,
        delete: async () => undefined,
      },
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ kind: 'bad_request' });
  });


  it('serves provider capabilities and persisted enable flags', async () => {
    const values = new Map<string, string>();
    const env = { NOVAFLIX_KV: {
      get: async (key: string) => values.get(key) ?? null,
      put: async (key: string, value: string | ArrayBuffer) => { values.set(key, String(value)); },
      delete: async (key: string) => { values.delete(key); },
    } };
    const before = await request('/api/providers', {}, env);
    expect(before.status).toBe(200);
    const providers = await before.json() as Array<{ kind: string; enabled: boolean; available: boolean }>;
    expect(providers.find((item) => item.kind === 'moviebox')).toMatchObject({ enabled: false, available: false });
    expect(providers.find((item) => item.kind === 'dramachi')).toMatchObject({ enabled: true, available: true });
    expect(providers.find((item) => item.kind === 'fourkhdhub')).toMatchObject({ enabled: true, available: true });
    expect(providers.find((item) => item.kind === 'addons')).toMatchObject({ enabled: false, available: true });
    expect(providers.find((item) => item.kind === 'bdix_circleftp')).toMatchObject({ enabled: false, available: false });

    const changed = await request('/api/providers/enabled', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'dramachi', enabled: false }),
    }, env);
    expect(changed.status).toBe(200);
    const after = await request('/api/providers', {}, env);
    const updated = await after.json() as Array<{ kind: string; enabled: boolean }>;
    expect(updated.find((item) => item.kind === 'dramachi')?.enabled).toBe(false);
  });


  it('normalizes unavailable provider flags while preserving migrated 4KHDHub settings', async () => {
    const legacy = JSON.stringify({
      active_provider: 'moviebox',
      moviebox_enabled: true,
      fourkhdhub_enabled: true,
      dramachi_enabled: true,
    });
    const env = { NOVAFLIX_KV: {
      get: async (key: string) => key === 'settings:v1' ? legacy : null,
      put: async () => undefined,
      delete: async () => undefined,
    } };
    const settingsResponse = await request('/api/settings', {}, env);
    expect(settingsResponse.status).toBe(200);
    await expect(settingsResponse.json()).resolves.toMatchObject({
      active_provider: 'dramachi',
      moviebox_enabled: false,
      fourkhdhub_enabled: true,
      dramachi_enabled: true,
    });
    const providersResponse = await request('/api/providers', {}, env);
    const providers = await providersResponse.json() as Array<{ kind: string; enabled: boolean; available: boolean }>;
    expect(providers.find((item) => item.kind === 'moviebox')).toMatchObject({ enabled: false, available: false });
    expect(providers.find((item) => item.kind === 'fourkhdhub')).toMatchObject({ enabled: false, available: false });
  });

  it('rejects unavailable providers in settings updates', async () => {
    const response = await request('/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ active_provider: 'moviebox', moviebox_enabled: true }),
    }, {
      NOVAFLIX_KV: {
        get: async () => null,
        put: async () => undefined,
        delete: async () => undefined,
      },
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ kind: 'bad_request' });
  });

  it('rejects enabling provider adapters that are not migrated', async () => {
    const response = await request('/api/providers/enabled', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'moviebox', enabled: true }),
    }, {
      NOVAFLIX_KV: {
        get: async () => null,
        put: async () => undefined,
        delete: async () => undefined,
      },
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ kind: 'bad_request' });
  });

  it('uses D1 upserts for history and atomic favourite toggles', async () => {
    const statements: Array<{ sql: string; values: unknown[] }> = [];
    const db = {
      prepare(sql: string) {
        const statement = {
          values: [] as unknown[],
          bind(...values: unknown[]) { this.values = values; return this; },
          async first<T>() { return { enabled: 1 } as T; },
          async all<T>() { return { results: [] as T[], success: true }; },
          async run() { statements.push({ sql, values: this.values }); return { success: true }; },
        };
        return statement;
      },
    };
    const history = await request('/api/history', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'dramachi', subject_id: 'title-1', season: 2, episode: 3, title: 'Example' }),
    }, { NOVAFLIX_DB: db });
    expect(history.status).toBe(200);
    expect(statements[0]?.sql).toContain('ON CONFLICT(collection, item_key) DO UPDATE');
    expect(statements[0]?.values[0]).toBe(JSON.stringify(['dramachi', 'title-1', 2]));

    const favorite = await request('/api/favorites', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'dramachi', subject_id: 'title-1', stype: 2 }),
    }, { NOVAFLIX_DB: db });
    expect(favorite.status).toBe(200);
    await expect(favorite.json()).resolves.toEqual({ favorite: true });
    expect(statements).toHaveLength(2);
  });

  it('rejects invalid history and favourite identities before persistence', async () => {
    const env = { NOVAFLIX_KV: {
      get: async () => null,
      put: async () => undefined,
      delete: async () => undefined,
    } };
    const invalidSeason = await request('/api/history', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'dramachi', subject_id: 'title-1', season: -1 }),
    }, env);
    expect(invalidSeason.status).toBe(400);

    const invalidFavoriteType = await request('/api/favorites', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'dramachi', subject_id: 'title-1', stype: 'series' }),
    }, env);
    expect(invalidFavoriteType.status).toBe(400);

    const malformedFavorite = await request('/api/favorites', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: '{broken',
    }, env);
    expect(malformedFavorite.status).toBe(400);
  });

  it('allows enabling the migrated addon provider and reports only implemented capabilities', async () => {
    const env = testEnv();
    const updated = await request('/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ active_provider: 'addons', addons_enabled: true }),
    }, env);
    expect(updated.status).toBe(200);
    await expect(updated.json()).resolves.toMatchObject({
      active_provider: 'addons',
      addons_enabled: true,
    });

    const providers = await request('/api/providers', {}, env);
    expect(providers.status).toBe(200);
    const addon = (await providers.json() as Array<Record<string, unknown>>)
      .find((provider) => provider.kind === 'addons');
    expect(addon).toMatchObject({
      available: true,
      enabled: true,
      capabilities: {
        supports_search: true,
        supports_pagination: false,
        supports_series: true,
        supports_subtitles: false,
        supports_homepage: false,
      },
    });
  });

  it('returns complete default settings and rejects invalid setting types', async () => {
    const env = { NOVAFLIX_KV: {
      get: async () => null,
      put: async () => undefined,
      delete: async () => undefined,
    } };
    const response = await request('/api/settings', {}, env);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      active_provider: 'dramachi',
      moviebox_enabled: false,
      mature_content_enabled: false,
    });
    const invalid = await request('/api/settings', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ moviebox_enabled: 'yes' }),
    }, env);
    expect(invalid.status).toBe(400);

    const invalidDirectory = await request('/api/settings', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ download_dir: 42 }),
    }, env);
    expect(invalidDirectory.status).toBe(400);

    const invalidQuality = await request('/api/settings', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ default_quality: { value: '1080p' } }),
    }, env);
    expect(invalidQuality.status).toBe(400);

    const validNullableFields = await request('/api/settings', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ download_dir: null, default_quality: '1080p' }),
    }, env);
    expect(validNullableFields.status).toBe(200);
    await expect(validNullableFields.json()).resolves.toMatchObject({ download_dir: null, default_quality: '1080p' });
  });

  it('persists TV playlist configuration without fetching media URLs', async () => {
    const values = new Map<string, string>();
    const env = { NOVAFLIX_KV: {
      get: async (key: string) => values.get(key) ?? null,
      put: async (key: string, value: string | ArrayBuffer) => { values.set(key, String(value)); },
      delete: async (key: string) => { values.delete(key); },
    } };
    const empty = await request('/api/tv/playlists', {}, env);
    expect(empty.status).toBe(200);
    await expect(empty.json()).resolves.toEqual([]);

    const added = await request('/api/tv/playlists', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'https://media.example.org/playlist.m3u' }),
    }, env);
    expect(added.status).toBe(200);
    await expect(added.json()).resolves.toEqual(['https://media.example.org/playlist.m3u']);

    const listed = await request('/api/tv/playlists', {}, env);
    await expect(listed.json()).resolves.toEqual(['https://media.example.org/playlist.m3u']);

    const removed = await request('/api/tv/playlists/0', { method: 'DELETE' }, env);
    expect(removed.status).toBe(200);
    await expect(removed.json()).resolves.toEqual([]);
  });

  it('rejects unsafe and duplicate TV playlist URLs without fetching them', async () => {
    const values = new Map<string, string>();
    const env = { NOVAFLIX_KV: {
      get: async (key: string) => values.get(key) ?? null,
      put: async (key: string, value: string | ArrayBuffer) => { values.set(key, String(value)); },
      delete: async (key: string) => { values.delete(key); },
    } };
    for (const source of [
      'http://media.example.org/list.m3u',
      'https://user:pass@media.example.org/list.m3u',
      'https://localhost/list.m3u',
      'https://127.0.0.1/list.m3u',
      'https://192.168.1.10/list.m3u',
      'https://[::1]/list.m3u',
      'https://nas.internal/list.m3u',
      'file:///etc/passwd',
      'not-a-url',
    ]) {
      const response = await request('/api/tv/playlists', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source }),
      }, env);
      expect(response.status).toBe(400);
    }
    const add = () => request('/api/tv/playlists', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'https://media.example.org/list.m3u' }),
    }, env);
    expect((await add()).status).toBe(200);
    expect((await add()).status).toBe(400);
  });

  it('stores TV playlist settings in D1 app_settings when D1 is configured', async () => {
    const statements: Array<{ sql: string; values: unknown[] }> = [];
    const db = {
      prepare(sql: string) {
        const statement = {
          values: [] as unknown[],
          bind(...values: unknown[]) { this.values = values; return this; },
          async first<T>() { return null as T | null; },
          async all<T>() { return { results: [] as T[], success: true }; },
          async run() { statements.push({ sql, values: this.values }); return { success: true }; },
        };
        return statement;
      },
    };
    const response = await request('/api/tv/playlists', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'https://licensed.example.org/channels.m3u' }),
    }, { NOVAFLIX_DB: db });
    expect(response.status).toBe(200);
    expect(statements).toHaveLength(1);
    expect(statements[0]?.sql).toContain("VALUES ('tv', ?)");
    expect(statements[0]?.values[0]).toContain('licensed.example.org');
  });


  it('parses only allowlisted TV playlists with bounded, non-redirecting fetches', async () => {
    const values = new Map<string, string>([
      ['tv:v1', JSON.stringify({ playlists: ['https://lists.example.org/owned.m3u'], show_logos: true })],
    ]);
    const env = {
      TV_ALLOWED_HOSTS: 'lists.example.org',
      TV_STREAM_ALLOWED_HOSTS: 'streams.example.org',
      NOVAFLIX_KV: {
        get: async (key: string) => values.get(key) ?? null,
        put: async (key: string, value: string | ArrayBuffer) => { values.set(key, String(value)); },
        delete: async (key: string) => { values.delete(key); },
      },
    };
    const upstream = vi.fn(async (_input: RequestInfo | URL) => new Response([
      '#EXTM3U',
      '#EXTINF:-1 tvg-id="news.one" tvg-logo="https://images.example.org/news.png" group-title="News",News One',
      'https://streams.example.org/news/index.m3u8',
      '#EXTINF:-1 group-title="Music",Music One',
      'https://streams.example.org/music/index.m3u8',
      '#EXTINF:-1 group-title="Unapproved",Hidden One',
      'https://unapproved.example.org/hidden/index.m3u8',
      '#EXTINF:-1 group-title="Adult",Adult Channel',
      'https://streams.example.org/adult/index.m3u8',
      '#EXTINF:-1 group-title="Sportsbook",Betting Channel',
      'https://streams.example.org/betting/index.m3u8',
      '#EXTINF:-1,Unsafe',
      'file:///etc/passwd',
    ].join('\n'), { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } }));
    vi.stubGlobal('fetch', upstream);
    const response = await request('/api/tv/channels', {}, env);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual([
      {
        id: 'news.one', tvg_id: 'news.one', name: 'News One',
        logo: 'https://images.example.org/news.png', group: 'News', country: null,
        stream_url: 'https://streams.example.org/news/index.m3u8',
        url: 'https://streams.example.org/news/index.m3u8', playback_token: null,
      },
      {
        id: 'https://streams.example.org/music/index.m3u8', tvg_id: null, name: 'Music One',
        logo: '', group: 'Music', country: null,
        stream_url: 'https://streams.example.org/music/index.m3u8',
        url: 'https://streams.example.org/music/index.m3u8', playback_token: null,
      },
    ]);
    expect(upstream).toHaveBeenCalledOnce();
    expect(String(upstream.mock.calls[0]?.[0])).toBe('https://lists.example.org/owned.m3u');
  });

  it('issues short-lived playback tokens only for filtered TV channels', async () => {
    const values = new Map<string, string>([
      ['tv:v1', JSON.stringify({ playlists: ['https://lists.example.org/owned.m3u'] })],
    ]);
    const streamUrl = 'https://streams.example.org/live/news.ts';
    const upstream = vi.fn()
      .mockResolvedValueOnce(new Response('#EXTM3U\n#EXTINF:-1 group-title="News",Local News\n' + streamUrl + '\n', {
        status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      }))
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), {
        status: 200, headers: { 'content-type': 'video/mp2t', 'content-length': '3' },
      }));
    vi.stubGlobal('fetch', upstream);
    const env = {
      TV_ALLOWED_HOSTS: 'lists.example.org',
      TV_STREAM_ALLOWED_HOSTS: 'streams.example.org',
      TV_SESSION_SECRET,
      NOVAFLIX_KV: {
        get: async (key: string) => values.get(key) ?? null,
        put: async () => undefined,
        delete: async () => undefined,
      },
    };
    const channelsResponse = await request('/api/tv/channels', {}, env);
    expect(channelsResponse.status).toBe(200);
    const channels = await channelsResponse.json() as Array<{ stream_url: string; playback_token: string | null }>;
    expect(channels).toHaveLength(1);
    expect(channels[0]?.playback_token).toBeTruthy();
    const streamPath = '/api/tv/stream?url=' + encodeURIComponent(streamUrl) + '&session=' + encodeURIComponent(channels[0]!.playback_token!);
    const streamResponse = await request(streamPath, {}, env);
    expect(streamResponse.status).toBe(200);
    expect(Array.from(new Uint8Array(await streamResponse.arrayBuffer()))).toEqual([1, 2, 3]);
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it('does not fetch TV playlists when TV is disabled in settings', async () => {
    const values = new Map<string, string>([
      ['tv:v1', JSON.stringify({ playlists: ['https://lists.example.org/owned.m3u'] })],
      ['settings:v1', JSON.stringify({ tv_enabled: false })],
    ]);
    const upstream = vi.fn(async (_input: RequestInfo | URL) => new Response('#EXTM3U'));
    vi.stubGlobal('fetch', upstream);
    const response = await request('/api/tv/channels', {}, {
      TV_ALLOWED_HOSTS: 'lists.example.org',
      TV_STREAM_ALLOWED_HOSTS: 'streams.example.org',
      NOVAFLIX_KV: {
        get: async (key: string) => values.get(key) ?? null,
        put: async () => undefined,
        delete: async () => undefined,
      },
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual([]);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('does not fetch a TV playlist host outside the exact allowlist', async () => {
    const values = new Map<string, string>([
      ['tv:v1', JSON.stringify({ playlists: ['https://lists.example.org/owned.m3u'] })],
    ]);
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    const response = await request('/api/tv/channels', {}, {
      TV_ALLOWED_HOSTS: 'other.example.org',
      TV_STREAM_ALLOWED_HOSTS: 'streams.example.org',
      NOVAFLIX_KV: {
        get: async (key: string) => values.get(key) ?? null,
        put: async () => undefined,
        delete: async () => undefined,
      },
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual([]);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('reports failed TV playlist refreshes when an approved source redirects', async () => {
    const values = new Map<string, string>([
      ['tv:v1', JSON.stringify({ playlists: ['https://lists.example.org/owned.m3u'] })],
    ]);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, {
      status: 302, headers: { location: 'https://other.example.org/redirected.m3u' },
    })));
    const response = await request('/api/tv/refresh', { method: 'POST' }, {
      TV_ALLOWED_HOSTS: 'lists.example.org',
      TV_STREAM_ALLOWED_HOSTS: 'streams.example.org',
      NOVAFLIX_KV: {
        get: async (key: string) => values.get(key) ?? null,
        put: async () => undefined,
        delete: async () => undefined,
      },
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, channels: 0, failed_playlists: 1 });
  });


  it('rewrites approved HLS manifest references through the TV proxy', async () => {
    const upstream = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => new Response([
      '#EXTM3U',
      '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
      '#EXTINF:10,Example',
      'segment-1.ts',
    ].join('\n'), { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } }));
    vi.stubGlobal('fetch', upstream);
    const streamSource = 'https://streams.example.org/live/master.m3u8?token=abc';
    const response = await request(await tvStreamPath(streamSource), {}, {
      TV_STREAM_ALLOWED_HOSTS: 'streams.example.org', TV_SESSION_SECRET,
    });
    expect(response.status).toBe(200);
    const manifest = await response.text();
    expect(manifest).toMatch(/\/api\/tv\/stream\?url=https%3A%2F%2Fstreams\.example\.org%2Flive%2Fkey\.bin%3Ftoken%3Dabc&session=[A-Za-z0-9_.-]+/);
    expect(manifest).toMatch(/\/api\/tv\/stream\?url=https%3A%2F%2Fstreams\.example\.org%2Flive%2Fsegment-1\.ts%3Ftoken%3Dabc&session=[A-Za-z0-9_.-]+/);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(upstream).toHaveBeenCalledOnce();
    expect((upstream.mock.calls[0]?.[1] as RequestInit).redirect).toBe('manual');
  });

  it('preserves byte-range semantics for approved TV stream segments', async () => {
    const upstream = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => new Response(new Uint8Array([1, 2, 3]), {
      status: 206,
      headers: { 'content-type': 'video/mp2t', 'content-length': '3', 'content-range': 'bytes 0-2/10' },
    }));
    vi.stubGlobal('fetch', upstream);
    const streamSource = 'https://streams.example.org/live/segment.ts';
    const response = await request(await tvStreamPath(streamSource), {
      headers: { range: 'bytes=0-2' },
    }, { TV_STREAM_ALLOWED_HOSTS: 'streams.example.org', TV_SESSION_SECRET });
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe('bytes 0-2/10');
    expect(response.headers.get('accept-ranges')).toBe('bytes');
    expect(Array.from(new Uint8Array(await response.arrayBuffer()))).toEqual([1, 2, 3]);
    expect((upstream.mock.calls[0]?.[1] as RequestInit).headers).toMatchObject({ Range: 'bytes=0-2' });
  });

  it('rejects TV proxy targets and manifest references outside the stream allowlist', async () => {
    const upstream = vi.fn(async () => new Response('#EXTM3U\nhttps://evil.example.org/segment.ts\n', {
      status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' },
    }));
    vi.stubGlobal('fetch', upstream);
    const approvedSource = 'https://streams.example.org/live/master.m3u8';
    const target = await request(await tvStreamPath('https://evil.example.org/live.m3u8', approvedSource), {}, {
      TV_STREAM_ALLOWED_HOSTS: 'streams.example.org', TV_SESSION_SECRET,
    });
    expect(target.status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();

    const manifest = await request(await tvStreamPath(approvedSource), {}, {
      TV_STREAM_ALLOWED_HOSTS: 'streams.example.org', TV_SESSION_SECRET,
    });
    expect(manifest.status).toBe(502);
    await expect(manifest.json()).resolves.toMatchObject({ kind: 'upstream' });
  });

  it('rejects same-host HLS references outside the signed channel directory', async () => {
    const source = 'https://streams.example.org/live/master.m3u8';
    const upstream = vi.fn(async () => new Response('#EXTM3U\nhttps://streams.example.org/other/segment.ts\n', {
      status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' },
    }));
    vi.stubGlobal('fetch', upstream);
    const response = await request(await tvStreamPath(source), {}, {
      TV_STREAM_ALLOWED_HOSTS: 'streams.example.org', TV_SESSION_SECRET,
    });
    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toMatchObject({ kind: 'upstream' });
    expect(upstream).toHaveBeenCalledOnce();
  });

  it('rejects missing, tampered, and expired TV playback tokens', async () => {
    const source = 'https://streams.example.org/live/segment.ts';
    const valid = await makeTvSessionToken(source);
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    const missing = await request('/api/tv/stream?url=' + encodeURIComponent(source), {}, {
      TV_STREAM_ALLOWED_HOSTS: 'streams.example.org', TV_SESSION_SECRET,
    });
    expect(missing.status).toBe(403);
    const tampered = await request('/api/tv/stream?url=' + encodeURIComponent(source) + '&session=' + encodeURIComponent(valid.slice(0, -1) + (valid.endsWith('a') ? 'b' : 'a')), {}, {
      TV_STREAM_ALLOWED_HOSTS: 'streams.example.org', TV_SESSION_SECRET,
    });
    expect(tampered.status).toBe(403);
    const expiredToken = await makeTvSessionToken(source, Math.floor(Date.now() / 1000) - 1);
    const expired = await request('/api/tv/stream?url=' + encodeURIComponent(source) + '&session=' + encodeURIComponent(expiredToken), {}, {
      TV_STREAM_ALLOWED_HOSTS: 'streams.example.org', TV_SESSION_SECRET,
    });
    expect(expired.status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('rejects malformed and multi-range TV proxy requests', async () => {
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    const streamSource = 'https://streams.example.org/live/segment.ts';
    const response = await request(await tvStreamPath(streamSource), {
      headers: { range: 'bytes=0-2,4-6' },
    }, { TV_STREAM_ALLOWED_HOSTS: 'streams.example.org', TV_SESSION_SECRET });
    expect(response.status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });


  it('keeps DASH manifests disabled and cancels the unused upstream body', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode('<MPD />')); },
      cancel() { cancelled = true; },
    });
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL) => new Response(body, {
      status: 200, headers: { 'content-type': 'application/dash+xml' },
    })));
    const streamSource = 'https://streams.example.org/live/master.mpd';
    const response = await request(await tvStreamPath(streamSource), {}, {
      TV_STREAM_ALLOWED_HOSTS: 'streams.example.org', TV_SESSION_SECRET,
    });
    expect(response.status).toBe(501);
    expect(cancelled).toBe(true);
  });

  it('rejects redirects from approved TV stream hosts instead of following them', async () => {
    const upstream = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => new Response(null, {
      status: 302, headers: { location: 'https://evil.example.org/segment.ts' },
    }));
    vi.stubGlobal('fetch', upstream);
    const streamSource = 'https://streams.example.org/live/segment.ts';
    const response = await request(await tvStreamPath(streamSource), {}, {
      TV_STREAM_ALLOWED_HOSTS: 'streams.example.org', TV_SESSION_SECRET,
    });
    expect(response.status).toBe(502);
    expect((upstream.mock.calls[0]?.[1] as RequestInit).redirect).toBe('manual');
  });

  it('rejects range requests for HLS manifests before rewriting partial content', async () => {
    const upstream = vi.fn(async (_input: RequestInfo | URL) => new Response('#EXTM3U\n', {
      status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' },
    }));
    vi.stubGlobal('fetch', upstream);
    const streamSource = 'https://streams.example.org/live/master.m3u8';
    const response = await request(await tvStreamPath(streamSource), {
      headers: { range: 'bytes=0-10' },
    }, { TV_STREAM_ALLOWED_HOSTS: 'streams.example.org', TV_SESSION_SECRET });
    expect(response.status).toBe(400);
  });

});
