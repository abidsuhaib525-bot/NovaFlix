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

describe('API wire contract: unported playback and download routes', () => {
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
    ['POST', '/api/playback/session'],
    ['GET', '/api/playback/session-1/https/cdn.example/manifest.m3u8'],
  ])('returns an explicit unavailable response for %s %s', async (method, path) => {
    const response = await app.request(path, { method }, env);
    expect(response.status).toBe(501);
    await expect(response.json()).resolves.toMatchObject({ kind: 'unavailable' });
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
