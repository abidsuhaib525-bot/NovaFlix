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

describe('API wire contract: errors', () => {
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
      name: 'invalid page',
      path: '/api/search?provider=dramachi&q=example&page=0',
      status: 400,
      body: { kind: 'bad_request', error: 'page must be a whole number between 1 and 1000.' },
    },
    {
      name: 'unported provider adapter',
      path: '/api/search?provider=moviebox&q=example',
      status: 501,
      body: {
        kind: 'unavailable',
        error: 'Search for moviebox is not migrated yet. See worker/MIGRATION.md for the remaining integration work.',
      },
    },
  ])('returns the expected status and JSON shape for $name', async ({ path, status, body }) => {
    const response = await app.request(path, {}, env);
    expect(response.status).toBe(status);
    expect(response.headers.get('content-type')).toContain('application/json');
    await expect(response.json()).resolves.toEqual({ error: body.error, kind: body.kind });
  });
});
