import { env as workerEnv, exports } from 'cloudflare:workers';
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface RuntimeEnv {
  PLAYBACK_SESSIONS: DurableObjectNamespace;
  PLAYBACK_SESSION_REGISTRY: DurableObjectNamespace;
}

const env = workerEnv as unknown as RuntimeEnv;
const worker = exports as unknown as {
  default: { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> };
};
const createdSessionIds: string[] = [];

const sessionBody = {
  provider: 'moviebox',
  url: 'https://media.example.com/dash/master.mpd?signature=runtime-test',
  headers: [['Referer', 'https://media.example.com/']],
  subtitle: null,
  subtitles: [],
  source_label: 'Runtime test',
  max_height: 1080,
};

async function createSession(
  requestBody: typeof sessionBody = sessionBody,
): Promise<{ sessionId: string; stub: DurableObjectStub; body: Record<string, unknown> }> {
  const response = await worker.default.fetch('https://novaflix.test/api/playback/session', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(requestBody),
  });
  expect(response.status).toBe(201);
  const body = await response.json() as Record<string, unknown>;
  const sessionId = body.session_id;
  expect(typeof sessionId).toBe('string');
  createdSessionIds.push(sessionId as string);
  const id = env.PLAYBACK_SESSIONS.idFromName(sessionId as string);
  return { sessionId: sessionId as string, stub: env.PLAYBACK_SESSIONS.get(id), body };
}

describe('Cloudflare workerd playback runtime', () => {
  afterEach(async () => {
    const registry = env.PLAYBACK_SESSION_REGISTRY.get(
      env.PLAYBACK_SESSION_REGISTRY.idFromName('global'),
    );
    for (const sessionId of createdSessionIds.splice(0)) {
      const session = env.PLAYBACK_SESSIONS.get(env.PLAYBACK_SESSIONS.idFromName(sessionId));
      await session.fetch('https://session.internal/session', { method: 'DELETE' });
      await registry.fetch('https://registry.internal/remove', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ session_id: sessionId }),
      });
    }
  });

  it('creates a session through Hono and persists it in a real SQLite-backed Durable Object', async () => {
    const created = await createSession();
    expect(created.body).toMatchObject({
      session_id: created.sessionId,
      source: { provider: 'moviebox', headers: [] },
    });

    const firstRead = await created.stub.fetch('https://session.internal/session');
    expect(firstRead.status).toBe(200);
    const session = await firstRead.json() as { session: { target_host: string; max_height: number } };
    expect(session.session).toMatchObject({
      target_host: 'media.example.com',
      max_height: 1080,
    });

    // A second stub lookup must observe the same durable record.
    const secondStub = env.PLAYBACK_SESSIONS.get(
      env.PLAYBACK_SESSIONS.idFromName(created.sessionId),
    );
    const secondRead = await secondStub.fetch('https://session.internal/session');
    expect(secondRead.status).toBe(200);
    expect(await secondRead.json()).toMatchObject({
      session: { source_url: sessionBody.url, provider: 'moviebox' },
    });
  });

  it('stores and retrieves a maximum-sized segment without exceeding SQLite DO value limits', async () => {
    const created = await createSession();
    const bytes = new Uint8Array(4 * 1024 * 1024);
    bytes.fill(0x5a);
    const put = await created.stub.fetch('https://session.internal/cache', {
      method: 'POST',
      headers: {
        'content-type': 'video/iso.segment',
        'content-length': String(bytes.byteLength),
        'x-cache-url': 'https://media.example.com/dash/runtime-segment.m4s',
      },
      body: bytes.buffer,
    });
    expect(put.status).toBe(200);
    await expect(put.json()).resolves.toMatchObject({ ok: true, cached: true });

    await evictDurableObject(created.stub);
    const get = await created.stub.fetch(
      'https://session.internal/cache?url=' +
        encodeURIComponent('https://media.example.com/dash/runtime-segment.m4s'),
    );
    expect(get.status).toBe(200);
    const restored = new Uint8Array(await get.arrayBuffer());
    expect(restored.byteLength).toBe(bytes.byteLength);
    expect(restored[0]).toBe(0x5a);
    expect(restored[restored.length - 1]).toBe(0x5a);
  });

  it('enforces the eight-session cap under concurrent creation across real Durable Objects', async () => {
    const created = await Promise.all(Array.from({ length: 9 }, () => createSession()));
    const sessionReads = await Promise.all(created.map(({ stub }) =>
      stub.fetch('https://session.internal/session'),
    ));
    expect(sessionReads.filter((response) => response.status === 200)).toHaveLength(8);
    expect(sessionReads.filter((response) => response.status === 404)).toHaveLength(1);
  });

  it('rewrites an HLS manifest through the real Worker route and workerd fetch runtime', async () => {
    const created = await createSession({
      ...sessionBody,
      url: 'https://media.example.com/dash/master.m3u8?signature=runtime-test',
    });
    let requestedUrl = '';
    const upstream = vi.fn(async (input: RequestInfo | URL) => {
      requestedUrl = String(input);
      return new Response(
        '#EXTM3U\\n#EXTINF:4,\\nsegment.ts\\n',
        { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } },
      );
    });
    vi.stubGlobal('fetch', upstream);

    const manifestUrl = created.body.manifest_url;
    expect(typeof manifestUrl).toBe('string');
    expect(manifestUrl).toContain('master.m3u8');
    const response = await worker.default.fetch(manifestUrl as string);
    expect(requestedUrl).toContain('master.m3u8');
    expect(response.status).toBe(200);
    const playlist = await response.text();
    expect(playlist).toContain(`/api/playback/${created.sessionId}/https/media.example.com/dash/segment.ts`);
    expect(upstream).toHaveBeenCalledOnce();
  });

  it('rejects upstream redirects in the actual Worker route without following them', async () => {
    const created = await createSession();
    let capturedOptions: RequestInit | undefined;
    const upstream = vi.fn(async (_input: RequestInfo | URL, options?: RequestInit) => {
      capturedOptions = options;
      return new Response(null, {
        status: 302,
        headers: { location: 'https://evil.example/redirect-target.m3u8' },
      });
    });
    vi.stubGlobal('fetch', upstream);

    const response = await worker.default.fetch(created.body.manifest_url as string);
    expect(response.status).toBe(502);
    expect(upstream).toHaveBeenCalledOnce();
    expect(capturedOptions?.redirect).toBe('manual');
  });

  it('runs the Durable Object idle alarm in workerd and expires an idle session', async () => {
    const created = await createSession();
    await runInDurableObject(created.stub as never, async (_instance, state) => {
      const stored = await state.storage.get<Record<string, unknown>>('session:v1');
      expect(stored).toBeDefined();
      await state.storage.put('session:v1', {
        ...stored,
        last_activity_at: Date.now() - 11 * 60 * 1000,
      });
    });

    const ran = await runDurableObjectAlarm(created.stub);
    expect(ran).toBe(true);
    const response = await created.stub.fetch('https://session.internal/session');
    expect(response.status).toBe(404);
  });
});
