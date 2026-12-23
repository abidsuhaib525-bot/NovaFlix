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
      { kind: 'addons', label: 'Addons', available: false, enabled: false },
    ]);
    expect(providers.every((provider) => typeof provider.capabilities.supports_search === 'boolean')).toBe(true);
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
});
