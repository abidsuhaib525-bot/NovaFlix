import { describe, expect, it } from 'vitest';
import app from '../src/index';

function env(dramachiAuthorized = true) {
  const values = new Map<string, string>();
  return {
    APP_ENV: 'development',
    ACCESS_AUTH_DISABLED: 'true',
    DRAMACHI_AUTHORIZED: dramachiAuthorized ? 'true' : 'false',
    NOVAFLIX_KV: {
      get: async (key: string) => values.get(key) ?? null,
      put: async (key: string, value: string | ArrayBuffer) => { values.set(key, String(value)); },
      delete: async (key: string) => { values.delete(key); },
    },
  };
}

describe('API wire contract: providers', () => {
  it('returns the stable provider metadata and availability fields', async () => {
    const response = await app.request('/api/providers', {}, env(true));
    expect(response.status).toBe(200);
    const providers = await response.json() as Array<{
      kind: string;
      label: string;
      available: boolean;
      enabled: boolean;
      capabilities: Record<string, boolean>;
    }>;

    expect(providers.map(({ kind, label, available, enabled }) => ({
      kind, label, available, enabled,
    }))).toEqual([
      { kind: 'moviebox', label: 'MovieBox', available: false, enabled: false },
      { kind: 'fourkhdhub', label: '4KHDHub', available: false, enabled: false },
      { kind: 'dramachi', label: 'Dramachi', available: true, enabled: true },
      { kind: 'bdix_circleftp', label: 'CircleFTP (BDIX)', available: false, enabled: false },
      { kind: 'bdix_dhakaflix', label: 'DhakaFlix (BDIX)', available: false, enabled: false },
      { kind: 'addons', label: 'Addons', available: true, enabled: false },
    ]);
    expect(providers.every((provider) => typeof provider.capabilities.supports_search === 'boolean')).toBe(true);
    const addons = providers.find((provider) => provider.kind === 'addons');
    expect(addons).toMatchObject({
      available: true,
      enabled: false,
      capabilities: {
        supports_search: false,
        supports_pagination: false,
        supports_series: true,
        supports_subtitles: false,
        supports_homepage: false,
      },
    });
  });

  it('marks Dramachi unavailable when owner authorization is absent', async () => {
    const response = await app.request('/api/providers', {}, env(false));
    expect(response.status).toBe(200);
    const providers = await response.json() as Array<{
      kind: string;
      available: boolean;
      enabled: boolean;
    }>;
    const dramachi = providers.find((provider) => provider.kind === 'dramachi');
    expect(dramachi).toEqual({ kind: 'dramachi', label: 'Dramachi', available: false, capabilities: {
      supports_search: true,
      supports_pagination: true,
      supports_series: true,
      supports_subtitles: false,
      supports_homepage: false,
    }, enabled: false });
  });

  it('returns the complete nullable media-details shape for a movie', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({
      album: [{ title: 'Example Movie', content: 'movies', year: '2025', storyline: '', director: '', genres: '', thumb: '' }],
    }), { status: 200 })) as typeof fetch;
    try {
      const response = await app.request('/api/details?provider=dramachi&id=movie-42', {}, env(true));
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        id: { provider: 'dramachi', value: 'movie-42' },
        title: 'Example Movie',
        media_type: 'movie',
        year: '2025',
        description: null,
        tagline: null,
        imdb_rating: null,
        director: null,
        stars: null,
        prints: null,
        audios: null,
        poster_url: null,
        duration: null,
        genres: [],
        seasons: [],
        dubs: [],
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
