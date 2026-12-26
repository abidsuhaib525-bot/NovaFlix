import { describe, expect, it } from 'vitest';
import app from '../src/index';

const env = {
  APP_ENV: 'development',
  ACCESS_AUTH_DISABLED: 'true',
  DRAMACHI_AUTHORIZED: 'true',
  NOVAFLIX_KV: {
    get: async () => null,
    put: async () => undefined,
    delete: async () => undefined,
  },
};

describe('API wire contract: download routes without media service configuration', () => {
  it.each([
    ['GET', '/api/downloads'],
    ['POST', '/api/downloads'],
    ['DELETE', '/api/downloads'],
    ['GET', '/api/downloads/direct'],
    ['GET', '/api/downloads/stream'],
    ['GET', '/api/downloads/job-1/file'],
    ['POST', '/api/downloads/job-1/pause'],
    ['POST', '/api/downloads/job-1/resume'],
    ['POST', '/api/downloads/job-1/cancel'],
    ['DELETE', '/api/downloads/job-1'],
   ])('fails closed with a stable unavailable response for %s %s', async (method, path) => {
    const response = await app.request(path, { method }, env);
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ kind: 'media_worker_unavailable' });
  });
});

describe('API wire contract: playback route availability', () => {
  it('fails closed when playback storage and the owner allowlist are not configured', async () => {
    const response = await app.request('/api/playback/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    }, env);
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ kind: 'unavailable' });
  });

  it('returns 404 for an unknown or expired playback session', async () => {
    const namespace = {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async () => new Response(JSON.stringify({
          error: 'Playback session was not found or has expired.',
          kind: 'not_found',
        }), { status: 404, headers: { 'content-type': 'application/json' } }),
      }),
    };
    const response = await app.request(
      '/api/playback/00000000000000000000000000000000/https/cdn.example/manifest.m3u8',
      {},
      { ...env, PLAYBACK_SESSIONS: namespace, PLAYBACK_ALLOWED_HOSTS: 'cdn.example' },
    );
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ kind: 'not_found' });
  });
});

import emptySuggestions from '../../contracts/api/search-suggestions-empty.json';

// Both Rust and Worker tests consume this fixture so their wire contract cannot drift.
describe('API wire contract: empty search suggestions', () => {
  it('matches the shared cross-runtime fixture', async () => {
    const response = await app.request(emptySuggestions.request.path, {}, env);
    expect(response.status).toBe(emptySuggestions.response.status);
    expect(response.headers.get('content-type')).toContain('application/json');
    await expect(response.json()).resolves.toEqual(emptySuggestions.response.body);
  });
});

describe('API wire contract: search validation errors', () => {
  it.each([
    {
      name: 'missing provider',
      path: '/api/search?q=example',
      status: 400,
      body: { kind: 'bad_request', error: 'provider is required.' },
    },
    {
      name: 'unknown provider',
      path: '/api/search?provider=unknown&q=example',
      status: 400,
      body: { kind: 'bad_request', error: 'Unknown provider.' },
    },
    {
      name: 'invalid page for an authorized provider',
      path: '/api/search?provider=dramachi&q=example&page=0',
      status: 400,
      body: { kind: 'bad_request', error: 'page must be a whole number between 1 and 1000.' },
    },
  ])('returns the expected status and JSON shape for $name', async ({ path, status, body }) => {
    const response = await app.request(path, {}, env);
    expect(response.status).toBe(status);
    expect(response.headers.get('content-type')).toContain('application/json');
    await expect(response.json()).resolves.toEqual({ error: body.error, kind: body.kind });
  });
});
