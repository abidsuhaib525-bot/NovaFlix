import { describe, expect, it } from 'vitest';
import app from '../src/index';

function testEnv() {
  const values = new Map<string, string>();
  return {
    APP_ENV: 'development',
    ACCESS_AUTH_DISABLED: 'true',
    DRAMACHI_AUTHORIZED: 'true',
    NOVAFLIX_KV: {
      get: async (key: string) => values.get(key) ?? null,
      put: async (key: string, value: string | ArrayBuffer) => { values.set(key, String(value)); },
      delete: async (key: string) => { values.delete(key); },
    },
  };
}

const json = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

describe('API wire contract: history and favorites', () => {
  it('upserts history by provider, title, season, and episode', async () => {
    const env = testEnv();
    const first = await app.request('/api/history', json({
      provider: 'dramachi', subject_id: 'series-1', title: 'Series',
      season: 1, episode: 2, progress_seconds: 80, duration_seconds: 120,
    }), env);
    expect(first.status).toBe(200);

    const replacement = await app.request('/api/history', json({
      provider: 'dramachi', subject_id: 'series-1', title: 'Series',
      season: 1, episode: 2, progress_seconds: 110, duration_seconds: 120,
    }), env);
    expect(replacement.status).toBe(200);

    const history = await app.request('/api/history', {}, env);
    expect(history.status).toBe(200);
    const rows = await history.json() as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      provider: 'dramachi', subject_id: 'series-1',
      season: 1, episode: 2, progress_seconds: 110, duration_seconds: 120,
    });
  });

  it('deletes all episodes for one title and can clear history', async () => {
    const env = testEnv();
    for (const episode of [1, 2]) {
      await app.request('/api/history', json({
        provider: 'dramachi', subject_id: 'series-1', season: 1, episode,
      }), env);
    }
    await app.request('/api/history', json({
      provider: 'dramachi', subject_id: 'series-2', season: 0, episode: 0,
    }), env);

    const removed = await app.request('/api/history/dramachi/series-1', { method: 'DELETE' }, env);
    expect(removed.status).toBe(200);
    let rows = await (await app.request('/api/history', {}, env)).json() as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.subject_id).toBe('series-2');

    const cleared = await app.request('/api/history', { method: 'DELETE' }, env);
    expect(cleared.status).toBe(200);
    rows = await (await app.request('/api/history', {}, env)).json() as Array<Record<string, unknown>>;
    expect(rows).toEqual([]);
  });

  it('toggles a favorite and returns the resulting membership', async () => {
    const env = testEnv();
    const item = {
      provider: 'dramachi', subject_id: 'movie-7', title: 'Example Movie',
      release_year: '2025', stype: 1,
    };
    const added = await app.request('/api/favorites', json(item), env);
    expect(added.status).toBe(200);
    await expect(added.json()).resolves.toEqual({ favorite: true });

    const listed = await app.request('/api/favorites', {}, env);
    await expect(listed.json()).resolves.toMatchObject([
      { provider: 'dramachi', subject_id: 'movie-7', title: 'Example Movie', stype: 1 },
    ]);

    const removed = await app.request('/api/favorites', json(item), env);
    expect(removed.status).toBe(200);
    await expect(removed.json()).resolves.toEqual({ favorite: false });
    await expect((await app.request('/api/favorites', {}, env)).json()).resolves.toEqual([]);
  });

  it('keeps favorite identity separate for different media types', async () => {
    const env = testEnv();
    const movie = { provider: 'dramachi', subject_id: 'shared-id', stype: 1 };
    const series = { provider: 'dramachi', subject_id: 'shared-id', stype: 2 };
    await app.request('/api/favorites', json(movie), env);
    await app.request('/api/favorites', json(series), env);

    const listed = await app.request('/api/favorites', {}, env);
    const rows = await listed.json() as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.stype).sort()).toEqual([1, 2]);
  });
});
