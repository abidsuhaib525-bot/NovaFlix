import { afterEach, describe, expect, it, vi } from 'vitest';
import { proxyMediaWorkerRequest } from '../src/media-worker';

const env = {
  MEDIA_WORKER_URL: 'https://media.internal.example',
  MEDIA_WORKER_TOKEN: 'test-private-token',
};
const makeRequest = (path: string, init: RequestInit = {}) =>
  new Request('https://novaflix.example' + path, init);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('private media worker proxy', () => {
  it('fails closed when service configuration is missing or unsafe', async () => {
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    const missing = await proxyMediaWorkerRequest(makeRequest('/api/downloads'), {}, 'req-1');
    expect(missing.status).toBe(503);
    const unsafe = await proxyMediaWorkerRequest(makeRequest('/api/downloads'), {
      MEDIA_WORKER_URL: 'http://media.example.org',
      MEDIA_WORKER_TOKEN: 'token',
    }, 'req-2');
    expect(unsafe.status).toBe(503);

    for (const origin of [
      'https://127.0.0.1',
      'https://[::1]',
      'https://user:password@media.example.org',
      'https://media.example.org/private',
      'https://media.example.org:8443',
      'https://media.local',
      'https://media.internal',
    ]) {
      const rejected = await proxyMediaWorkerRequest(makeRequest('/api/downloads'), {
        MEDIA_WORKER_URL: origin,
        MEDIA_WORKER_TOKEN: 'token',
      }, 'req-unsafe');
      expect(rejected.status).toBe(503);
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it('forwards only the configured secret, request ID, method, path, and query', async () => {
    const upstream = vi.fn(async () => new Response(JSON.stringify({ tasks: [], active: 0 }), {
      status: 200, headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', upstream);
    const request = makeRequest('/api/downloads?state=active', {
      headers: { cookie: 'browser-session=secret', authorization: 'Bearer browser-token', 'x-forwarded-for': '127.0.0.1' },
    });
    const response = await proxyMediaWorkerRequest(request, env, 'request-123');
    expect(response.status).toBe(200);
    const [target, init] = upstream.mock.calls[0] as unknown as [URL, RequestInit];
    expect(String(target)).toBe('https://media.internal.example/api/downloads?state=active');
    expect(init.method).toBe('GET');
    expect(init.redirect).toBe('manual');
    const headers = new Headers(init.headers);
    expect(headers.get('x-novaflix-media-token')).toBe('test-private-token');
    expect(headers.get('x-request-id')).toBe('request-123');
    expect(headers.has('cookie')).toBe(false);
    expect(headers.has('authorization')).toBe(false);
    expect(headers.has('x-forwarded-for')).toBe(false);
  });

  it('rejects paths and methods outside the download API route contract', async () => {
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    const invalidPath = await proxyMediaWorkerRequest(makeRequest('/api/downloads-evil'), env, 'req');
    const invalidMethod = await proxyMediaWorkerRequest(makeRequest('/api/downloads/task-1/pause', {
      method: 'DELETE',
    }), env, 'req');
    const wrongVerb = await proxyMediaWorkerRequest(makeRequest('/api/downloads/direct', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    }), env, 'req');
    expect(invalidPath.status).toBe(400);
    expect(invalidMethod.status).toBe(400);
    expect(wrongVerb.status).toBe(400);
    for (const path of [
      '/api/downloads/task%2Fother/file',
      '/api/downloads/task.with.dot/file',
      `/api/downloads/${'a'.repeat(129)}/file`,
    ]) {
      const rejected = await proxyMediaWorkerRequest(makeRequest(path), env, 'req');
      expect(rejected.status).toBe(400);
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it('caps and validates JSON control bodies before forwarding', async () => {
    const upstream = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('{"ok":true}', {
      status: 200, headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', upstream);
    const invalid = await proxyMediaWorkerRequest(makeRequest('/api/downloads', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad',
    }), env, 'req');
    expect(invalid.status).toBe(400);
    const oversized = await proxyMediaWorkerRequest(makeRequest('/api/downloads', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ payload: 'x'.repeat(270_000) }),
    }), env, 'req');
    expect(oversized.status).toBe(413);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('forwards a valid JSON enqueue request and never forwards browser credentials', async () => {
    const upstream = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('{"ok":true}', {
      status: 202, headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', upstream);
    const response = await proxyMediaWorkerRequest(makeRequest('/api/downloads', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'private-cookie' },
      body: JSON.stringify({ provider: 'owned-source', subject_id: 'title-1' }),
    }), env, 'req-4');
    expect(response.status).toBe(202);
    const init = upstream.mock.calls[0]?.[1] as RequestInit;
    expect(init.body).toBeInstanceOf(Uint8Array);
    expect(new Headers(init.headers).has('cookie')).toBe(false);
  });

  it('preserves single byte ranges and rejects multi-range or misplaced range headers', async () => {
    const upstream = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(new Uint8Array([1, 2]), {
      status: 206, headers: { 'content-type': 'video/mp4', 'content-range': 'bytes 0-1/10', 'accept-ranges': 'bytes' },
    }));
    vi.stubGlobal('fetch', upstream);
    const valid = await proxyMediaWorkerRequest(makeRequest('/api/downloads/task-1/file', {
      headers: { range: 'bytes=0-1' },
    }), env, 'req');
    expect(valid.status).toBe(206);
    expect(new Headers(upstream.mock.calls[0]?.[1]?.headers).get('range')).toBe('bytes=0-1');
    const invalid = await proxyMediaWorkerRequest(makeRequest('/api/downloads/task-1/file', {
      headers: { range: 'bytes=0-1,4-5' },
    }), env, 'req');
    expect(invalid.status).toBe(400);
    const misplaced = await proxyMediaWorkerRequest(makeRequest('/api/downloads', {
      headers: { range: 'bytes=0-1' },
    }), env, 'req');
    expect(misplaced.status).toBe(400);

    for (const malformed of ['bytes=2-1', 'bytes=-0', 'bytes=-', 'bytes=9007199254740992-']) {
      const rejected = await proxyMediaWorkerRequest(makeRequest('/api/downloads/task-1/file', {
        headers: { range: malformed },
      }), env, 'req');
      expect(rejected.status).toBe(400);
    }
    expect(upstream).toHaveBeenCalledOnce();
  });

  it('streams upstream bodies and strips unsafe response headers', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array([1, 2, 3])); controller.close(); },
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, {
      status: 200,
      headers: {
        'content-type': 'video/mp4', 'content-length': '3',
        'content-disposition': 'attachment; filename="movie.mp4"',
        'set-cookie': 'session=secret', 'cache-control': 'public, max-age=3600',
      },
    })));
    const response = await proxyMediaWorkerRequest(makeRequest('/api/downloads/task-1/file'), env, 'req');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('video/mp4');
    expect(response.headers.get('content-disposition')).toContain('movie.mp4');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(Array.from(new Uint8Array(await response.arrayBuffer()))).toEqual([1, 2, 3]);
  });

  it('preserves upstream authorization failures without leaking response headers', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"error":"unauthorized"}', {
      status: 401,
      headers: {
        'content-type': 'application/json',
        'www-authenticate': 'Bearer',
        'set-cookie': 'media-session=secret',
      },
    })));
    const response = await proxyMediaWorkerRequest(makeRequest('/api/downloads'), env, 'req-auth');
    expect(response.status).toBe(401);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(response.headers.get('www-authenticate')).toBeNull();
    expect(response.headers.get('set-cookie')).toBeNull();
    await expect(response.json()).resolves.toMatchObject({ error: 'unauthorized' });
  });

  it('does not return an upstream body for HEAD requests', async () => {
    const upstream = vi.fn(async () => new Response('must not be returned', {
      status: 200, headers: { 'content-type': 'application/json', 'content-length': '20' },
    }));
    vi.stubGlobal('fetch', upstream);
    const response = await proxyMediaWorkerRequest(makeRequest('/api/downloads/task-1/file', {
      method: 'HEAD',
    }), env, 'req-head');
    expect(response.status).toBe(200);
    expect(response.body).toBeNull();
    expect(response.headers.get('content-length')).toBe('20');
  });

  it('rejects redirects and maps upstream network failures to a stable 503', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array([1])); },
      cancel() { cancelled = true; },
    });
    const upstream = vi.fn()
      .mockResolvedValueOnce(new Response(body, { status: 302, headers: { location: 'https://other.example.org/file' } }))
      .mockRejectedValueOnce(new Error('network down'));
    vi.stubGlobal('fetch', upstream);
    const redirected = await proxyMediaWorkerRequest(makeRequest('/api/downloads'), env, 'req');
    expect(redirected.status).toBe(502);
    expect(cancelled).toBe(true);
    const unavailable = await proxyMediaWorkerRequest(makeRequest('/api/downloads'), env, 'req');
    expect(unavailable.status).toBe(503);
    await expect(unavailable.json()).resolves.toMatchObject({ kind: 'media_worker_unavailable' });
  });
});
