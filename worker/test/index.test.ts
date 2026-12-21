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
});
