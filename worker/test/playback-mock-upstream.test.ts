import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import app from '../src/index';
import { handlePlaybackProxyRequest } from '../src/playback-handler';
import { PlaybackSessionDurableObject, PlaybackSessionRegistryDurableObject } from '../src/playback-session';
import type { PlaybackSessionRecord } from '../src/playback-session';

const realFetch = globalThis.fetch.bind(globalThis);

const session: PlaybackSessionRecord = {
  provider: 'moviebox',
  source_url: 'https://media.example.com/master/index.m3u8',
  subtitle: null,
  target_host: 'media.example.com',
  headers: [['user-agent', 'NovaFlix integration test']],
  subtitle_urls: [],
  subtitles: [],
  source_label: 'Mock upstream',
  max_height: null,
  created_at: 1,
  last_activity_at: 1,
};

describe('playback proxy against a local HTTP mock upstream', () => {
  let origin = '';
  const server = createServer((request, response) => {
    switch (request.url) {
      case '/redirect.m3u8':
        response.writeHead(302, { location: 'https://unapproved.example/escape.m3u8' });
        response.end();
        return;
      case '/oversized.m3u8':
        response.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
        response.write(new Uint8Array(700_000).fill(0x61));
        response.write(new Uint8Array(700_000).fill(0x62));
        response.end(new Uint8Array(700_000).fill(0x63));
        return;
      case '/unavailable.mp4':
        response.writeHead(503, { 'content-type': 'text/plain' });
        response.end('private upstream diagnostic that must not escape');
        return;
      case '/stream.mp4':
        response.writeHead(200, { 'content-type': 'video/mp4' });
        response.write(new Uint8Array([0, 1, 2, 3]));
        response.end(new Uint8Array([4, 5, 6, 7]));
        return;
      case '/disconnect.mp4':
        request.socket.destroy();
        return;
      default:
        response.writeHead(404);
        response.end();
    }
  });

  beforeAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address() as AddressInfo;
    origin = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  });

  function localFetch(): typeof fetch {
    return async (input: RequestInfo | URL, init?: RequestInit) => {
      const upstreamUrl = new URL(String(input));
      return fetch(new URL(upstreamUrl.pathname + upstreamUrl.search, origin), init);
    };
  }

  it('rejects redirects from the local upstream without following the external Location', async () => {
    let followedExternalRedirect = false;
    const fetcher: typeof fetch = async (input, init) => {
      const upstreamUrl = new URL(String(input));
      if (upstreamUrl.pathname === '/escape.m3u8') followedExternalRedirect = true;
      return fetch(new URL(upstreamUrl.pathname + upstreamUrl.search, origin), init);
    };

    const response = await handlePlaybackProxyRequest(
      'GET', '/https/media.example.com/redirect.m3u8', undefined,
      session, '/api/playback/test-session', fetcher,
    );

    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toMatchObject({ kind: 'upstream' });
    expect(followedExternalRedirect).toBe(false);
  });

  it('rejects an oversized chunked manifest even when Content-Length is absent', async () => {
    const response = await handlePlaybackProxyRequest(
      'GET', '/https/media.example.com/oversized.m3u8', undefined,
      session, '/api/playback/test-session', localFetch(),
    );

    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toMatchObject({ kind: 'upstream' });
  });

  it('returns a generic upstream error without exposing the upstream response body', async () => {
    const response = await handlePlaybackProxyRequest(
      'GET', '/https/media.example.com/unavailable.mp4', undefined,
      session, '/api/playback/test-session', localFetch(),
    );

    expect(response.status).toBe(503);
    const body = await response.text();
    expect(body).toContain('Upstream media is unavailable.');
    expect(body).not.toContain('private upstream diagnostic');
  });

  it('streams ordinary media bytes from the local upstream unchanged', async () => {
    const response = await handlePlaybackProxyRequest(
      'GET', '/https/media.example.com/stream.mp4', undefined,
      session, '/api/playback/test-session', localFetch(),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('video/mp4');
    expect(Array.from(new Uint8Array(await response.arrayBuffer()))).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it('converts a local upstream connection failure into a gateway error', async () => {
    const response = await handlePlaybackProxyRequest(
      'GET', '/https/media.example.com/disconnect.mp4', undefined,
      session, '/api/playback/test-session', localFetch(),
    );

    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toMatchObject({ kind: 'upstream' });
  });

  function makeRouteBindings() {
    const objects = new Map<string, PlaybackSessionDurableObject>();
    const sessions = {
      idFromName: (name: string) => name,
      get: (id: string) => {
        let object = objects.get(id);
        if (!object) {
          const values = new Map<string, unknown>();
          const storage = {
            get: async <T>(key: string) => values.get(key) as T | undefined,
            put: async <T>(key: string, value: T) => { values.set(key, value); },
            delete: async (key: string) => values.delete(key),
            setAlarm: async (_when: number | Date) => undefined,
            deleteAlarm: async () => undefined,
          };
          const state = {
            storage: {
              ...storage,
              transaction: async <T>(closure: (transaction: typeof storage) => Promise<T>) => closure(storage),
            },
          };
          object = new PlaybackSessionDurableObject(state as never, {
            PLAYBACK_ALLOWED_HOSTS: 'media.example.com',
          });
          objects.set(id, object);
        }
        return {
          fetch: (input: RequestInfo | URL, init?: RequestInit) =>
            object!.fetch(input instanceof Request ? input : new Request(input, init)),
        };
      },
    };
    const values = new Map<string, unknown>();
    const storage = {
      get: async <T>(key: string) => values.get(key) as T | undefined,
      put: async <T>(key: string, value: T) => { values.set(key, value); },
      delete: async (key: string) => values.delete(key),
      setAlarm: async (_when: number | Date) => undefined,
      deleteAlarm: async () => undefined,
    };
    const registry = new PlaybackSessionRegistryDurableObject({
      storage: {
        ...storage,
        transaction: async <T>(closure: (transaction: typeof storage) => Promise<T>) => closure(storage),
      },
    } as never, { PLAYBACK_SESSIONS: sessions });
    return {
      APP_ENV: 'development',
      ACCESS_AUTH_DISABLED: 'true',
      PLAYBACK_ALLOWED_HOSTS: 'media.example.com',
      PLAYBACK_SESSIONS: sessions,
      PLAYBACK_SESSION_REGISTRY: {
        idFromName: (name: string) => name,
        get: (_id: string) => ({
          fetch: (input: RequestInfo | URL, init?: RequestInit) =>
            registry.fetch(input instanceof Request ? input : new Request(input, init)),
        }),
      },
    };
  }

  afterEach(() => vi.unstubAllGlobals());

  it('exercises redirect rejection through the Hono route and local HTTP upstream', async () => {
    const bindings = makeRouteBindings();
    const create = await app.request('/api/playback/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'moviebox',
        url: 'https://media.example.com/redirect.m3u8',
        headers: [],
        subtitle: null,
        subtitles: [],
        source_label: 'Local mock',
        max_height: null,
      }),
    }, bindings);
    expect(create.status).toBe(201);
    const created = await create.json() as { manifest_url: string };
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const requested = new URL(String(input));
      calls.push(requested.pathname);
      return realFetch(new URL(requested.pathname + requested.search, origin), init);
    });

    const manifest = new URL(created.manifest_url);
    const response = await app.request(manifest.pathname + manifest.search, {}, bindings);

    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toMatchObject({ kind: 'upstream' });
    expect(calls).toEqual(['/redirect.m3u8']);
  });

});
