import { describe, expect, it } from 'vitest';
import app from '../src/index';

describe('NovaFlix Worker API', () => {
  it('exposes a health endpoint without requiring optional bindings', async () => {
    const response = await app.request('/api/health');
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      status: 'ok',
      runtime: 'cloudflare-workers',
      storage_configured: false,
    });
  });

  it('keeps API errors compatible with the frontend error contract', async () => {
    const response = await app.request('/api/unknown');
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      kind: 'not_found',
      error: 'No such endpoint',
    });
  });

  it('does not pretend native provider work has been migrated', async () => {
    const response = await app.request('/api/search?q=test');
    expect(response.status).toBe(501);
    await expect(response.json()).resolves.toMatchObject({ kind: 'unavailable' });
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
    const response = await app.request('/api/history/mark-watched', {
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

  it('returns 400 for malformed progress JSON instead of a storage error', async () => {
    const response = await app.request('/api/history/progress', {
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
    const before = await app.request('/api/providers', {}, env);
    expect(before.status).toBe(200);
    const providers = await before.json() as Array<{ kind: string; enabled: boolean; available: boolean }>;
    expect(providers.find((item) => item.kind === 'moviebox')).toMatchObject({ enabled: true, available: true });
    expect(providers.find((item) => item.kind === 'bdix_circleftp')).toMatchObject({ enabled: false, available: false });

    const changed = await app.request('/api/providers/enabled', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'dramachi', enabled: false }),
    }, env);
    expect(changed.status).toBe(200);
    const after = await app.request('/api/providers', {}, env);
    const updated = await after.json() as Array<{ kind: string; enabled: boolean }>;
    expect(updated.find((item) => item.kind === 'dramachi')?.enabled).toBe(false);
  });

  it('returns complete default settings and rejects invalid setting types', async () => {
    const env = { NOVAFLIX_KV: {
      get: async () => null,
      put: async () => undefined,
      delete: async () => undefined,
    } };
    const response = await app.request('/api/settings', {}, env);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      active_provider: 'moviebox',
      moviebox_enabled: true,
      mature_content_enabled: false,
    });
    const invalid = await app.request('/api/settings', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ moviebox_enabled: 'yes' }),
    }, env);
    expect(invalid.status).toBe(400);
  });
});
