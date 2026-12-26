import { describe, expect, it } from 'vitest';
import { PlaybackSessionDurableObject, PlaybackSessionRegistryDurableObject, type PlaybackSessionRecord } from '../src/playback-session';

function makeObject(allowedHosts = 'media.example.com, captions.example.net') {
  const values = new Map<string, unknown>();
  let alarmAt: number | Date | undefined;
  let alarmDeleted = false;
  const storage = {
    get: async <T>(key: string) => values.get(key) as T | undefined,
    put: async <T>(key: string, value: T) => { values.set(key, value); },
    delete: async (key: string) => values.delete(key),
    setAlarm: async (value: number | Date) => { alarmAt = value; },
    deleteAlarm: async () => { alarmDeleted = true; alarmAt = undefined; },
  };
  const state = {
    storage: {
      ...storage,
      transaction: async <T>(closure: (transaction: typeof storage) => Promise<T>) => closure(storage),
    },
  };
  const object = new PlaybackSessionDurableObject(state, { PLAYBACK_ALLOWED_HOSTS: allowedHosts });
  return { object, values, get alarmAt() { return alarmAt; }, get alarmDeleted() { return alarmDeleted; } };
}

const sessionBody = {
  provider: 'moviebox',
  url: 'https://media.example.com/dash/master.mpd?sig=abc',
  headers: [['Referer', 'https://media.example.com/'], ['X-Client-Token', 'secret-value']],
  subtitle: 'https://captions.example.net/en.vtt',
  subtitles: [],
  source_label: 'Direct',
  max_height: 1080,
};

describe('playback session Durable Object primitive', () => {
  it('creates a validated session and schedules idle expiry', async () => {
    const fixture = makeObject();
    const response = await fixture.object.fetch(new Request('https://do.internal/session', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(sessionBody),
    }));
    expect(response.status).toBe(201);
    const body = await response.json() as { session: PlaybackSessionRecord };
    expect(body.session).toMatchObject({
      provider: 'moviebox',
      target_host: 'media.example.com',
      source_url: sessionBody.url,
      subtitle_urls: [sessionBody.subtitle],
      subtitles: [],
      max_height: 1080,
    });
    expect(fixture.alarmAt).toBeGreaterThan(Date.now());
  });

  it('rejects playback session request bodies larger than 256 KiB', async () => {
    const fixture = makeObject();
    const oversized = JSON.stringify({ ...sessionBody, source_label: 'x'.repeat(256 * 1024) });
    const response = await fixture.object.fetch(new Request('https://do.internal/session', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: oversized,
    }));
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ kind: 'bad_request' });
  });
  it('rejects unapproved sources and subtitle hosts', async () => {
    const fixture = makeObject();
    for (const body of [
      { ...sessionBody, url: 'https://evil.example.org/master.mpd' },
      { ...sessionBody, subtitle: 'https://evil.example.org/en.vtt' },
    ]) {
      const response = await fixture.object.fetch(new Request('https://do.internal/session', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      }));
      expect(response.status).toBe(400);
    }
  });

  it('rejects unsafe or malformed forwarded headers', async () => {
    const fixture = makeObject();
    const response = await fixture.object.fetch(new Request('https://do.internal/session', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...sessionBody, headers: [['Cookie', 'session=secret']] }),
    }));
    expect(response.status).toBe(400);
  });

  it('rejects authorization and unreviewed provider headers', async () => {
    const fixture = makeObject();
    for (const header of [
      ['Authorization', 'Bearer secret'],
      ['Proxy-Authorization', 'secret'],
      ['X-Forwarded-For', '203.0.113.10'],
      ['X-Unreviewed-Token', 'secret'],
    ]) {
      const response = await fixture.object.fetch(new Request('https://do.internal/session', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...sessionBody, headers: [header] }),
      }));
      expect(response.status).toBe(400);
    }
  });

  it('fails closed when the owner allowlist is missing', async () => {
    const fixture = makeObject('');
    const response = await fixture.object.fetch(new Request('https://do.internal/session', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(sessionBody),
    }));
    expect(response.status).toBe(503);
  });

  it('returns 404 for missing sessions and deletes expired sessions on alarm', async () => {
    const fixture = makeObject();
    const missing = await fixture.object.fetch(new Request('https://do.internal/session'));
    expect(missing.status).toBe(404);
    const expired: PlaybackSessionRecord = {
      provider: 'moviebox', source_url: sessionBody.url, subtitle: null, target_host: 'media.example.com',
      headers: [], subtitle_urls: [], subtitles: [], source_label: 'Direct', max_height: null,
      created_at: 1, last_activity_at: 1,
    };
    fixture.values.set('session:v1', expired);
    await fixture.object.alarm();
    expect(fixture.values.has('session:v1')).toBe(false);
    expect(fixture.alarmDeleted).toBe(true);
  });

  it('deletes a session and its alarm explicitly', async () => {
    const fixture = makeObject();
    fixture.values.set('session:v1', {
      provider: 'moviebox', source_url: sessionBody.url, subtitle: null, target_host: 'media.example.com',
      headers: [], subtitle_urls: [], subtitles: [], source_label: 'Direct', max_height: null,
      created_at: Date.now(), last_activity_at: Date.now(),
    } satisfies PlaybackSessionRecord);
    const response = await fixture.object.fetch(new Request('https://do.internal/session', { method: 'DELETE' }));
    expect(response.status).toBe(200);
    expect(fixture.values.has('session:v1')).toBe(false);
    expect(fixture.alarmDeleted).toBe(true);
  });

  it('refreshes idle expiry when an active session is read', async () => {
    const fixture = makeObject();
    const now = Date.now();
    const active: PlaybackSessionRecord = {
      provider: 'moviebox', source_url: sessionBody.url, subtitle: null, target_host: 'media.example.com',
      headers: [], subtitle_urls: [], subtitles: [], source_label: 'Direct', max_height: null,
      created_at: now - 9 * 60 * 1000, last_activity_at: now - 9 * 60 * 1000,
    };
    fixture.values.set('session:v1', active);
    const response = await fixture.object.fetch(new Request('https://do.internal/session'));
    expect(response.status).toBe(200);
    expect(fixture.alarmAt).toBeGreaterThan(now + 9 * 60 * 1000);
    const body = await response.json() as { session: PlaybackSessionRecord };
    expect(body.session.last_activity_at).toBeGreaterThan(active.last_activity_at);
  });

  it('accepts Rust-compatible subtitle track objects and validates their metadata', async () => {
    const fixture = makeObject();
    const response = await fixture.object.fetch(new Request('https://do.internal/session', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...sessionBody,
        subtitle: null,
        subtitles: [
          { url: 'https://captions.example.net/en.vtt', lang: 'en', label: 'English' },
          { url: 'https://captions.example.net/ur.srt', lang: 'ur', label: 'Urdu' },
        ],
      }),
    }));
    expect(response.status).toBe(201);
    const body = await response.json() as { session: PlaybackSessionRecord };
    expect(body.session.subtitles).toEqual([
      { url: 'https://captions.example.net/en.vtt', lang: 'en', label: 'English' },
      { url: 'https://captions.example.net/ur.srt', lang: 'ur', label: 'Urdu' },
    ]);
    expect(body.session.subtitle_urls).toEqual([
      'https://captions.example.net/en.vtt',
      'https://captions.example.net/ur.srt',
    ]);
  });

  it('rejects invalid subtitle track metadata and malformed subtitle objects', async () => {
    const fixture = makeObject();
    for (const subtitles of [
      [{ url: 'https://captions.example.net/en.vtt', lang: 7, label: 'English' }],
      [{ url: 'https://captions.example.net/en.vtt', lang: 'e'.repeat(33), label: 'English' }],
      ['https://captions.example.net/en.vtt'],
    ]) {
      const response = await fixture.object.fetch(new Request('https://do.internal/session', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...sessionBody, subtitle: null, subtitles }),
      }));
      expect(response.status).toBe(400);
    }
  });

  it('normalizes the provider aliases accepted by the Rust ProviderKind enum', async () => {
    const fixture = makeObject();
    for (const [alias, canonical] of [
      ['movie_box', 'moviebox'],
      ['4khdhub', 'fourkhdhub'],
      ['four_k_hd_hub', 'fourkhdhub'],
      ['bdix_circle_ftp', 'bdix_circleftp'],
      ['bdix_dhaka_flix', 'bdix_dhakaflix'],
      ['addon', 'addons'],
    ]) {
      const response = await fixture.object.fetch(new Request('https://do.internal/session', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...sessionBody, provider: alias }),
      }));
      expect(response.status).toBe(201);
      const body = await response.json() as { session: PlaybackSessionRecord };
      expect(body.session.provider).toBe(canonical);
    }
  });

  it('uses the Rust provider label default and treats a zero quality cap as unset', async () => {
    const fixture = makeObject();
    const response = await fixture.object.fetch(new Request('https://do.internal/session', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...sessionBody, source_label: undefined, max_height: 0 }),
    }));
    expect(response.status).toBe(201);
    const body = await response.json() as { session: PlaybackSessionRecord };
    expect(body.session.source_label).toBe('MovieBox');
    expect(body.session.max_height).toBeNull();
  });

  it('stores and serves a bounded DASH segment cache entry', async () => {
    const fixture = makeObject();
    await fixture.object.fetch(new Request('https://do.internal/session', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(sessionBody),
    }));
    const segmentUrl = 'https://media.example.com/dash/seg-1.m4s?token=abc';
    const put = await fixture.object.fetch(new Request('https://do.internal/cache', {
      method: 'POST',
      headers: {
        'content-type': 'video/iso.segment',
        'content-length': '12',
        'x-cache-url': segmentUrl,
      },
      body: 'segment-data',
    }));
    expect(put.status).toBe(200);
    const get = await fixture.object.fetch(new Request(
      `https://do.internal/cache?url=${encodeURIComponent(segmentUrl)}`,
    ));
    expect(get.status).toBe(200);
    expect(get.headers.get('content-type')).toBe('video/iso.segment');
    expect(await get.text()).toBe('segment-data');
  });

  it('keeps the ten most recently used segment entries', async () => {
    const fixture = makeObject();
    await fixture.object.fetch(new Request('https://do.internal/session', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(sessionBody),
    }));
    const cacheUrl = (index: number) => `https://media.example.com/dash/seg-${index}.m4s`;
    for (let index = 0; index < 10; index++) {
      const response = await fixture.object.fetch(new Request('https://do.internal/cache', {
        method: 'POST',
        headers: { 'content-type': 'video/iso.segment', 'content-length': '1', 'x-cache-url': cacheUrl(index) },
        body: 'x',
      }));
      expect(response.status).toBe(200);
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
    const refreshed = await fixture.object.fetch(new Request(
      `https://do.internal/cache?url=${encodeURIComponent(cacheUrl(0))}`,
    ));
    expect(refreshed.status).toBe(200);
    await refreshed.arrayBuffer();
    const added = await fixture.object.fetch(new Request('https://do.internal/cache', {
      method: 'POST',
      headers: { 'content-type': 'video/iso.segment', 'content-length': '1', 'x-cache-url': cacheUrl(10) },
      body: 'x',
    }));
    expect(added.status).toBe(200);
    const oldest = await fixture.object.fetch(new Request(
      `https://do.internal/cache?url=${encodeURIComponent(cacheUrl(1))}`,
    ));
    const recent = await fixture.object.fetch(new Request(
      `https://do.internal/cache?url=${encodeURIComponent(cacheUrl(0))}`,
    ));
    expect(oldest.status).toBe(404);
    expect(recent.status).toBe(200);
  });

  it('coordinates one in-flight fetch per cached DASH segment', async () => {
    const fixture = makeObject();
    await fixture.object.fetch(new Request('https://do.internal/session', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(sessionBody),
    }));
    const url = 'https://media.example.com/dash/seg-1.m4s';
    const first = await fixture.object.fetch(new Request('https://do.internal/cache/claim', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url, token: 'leader-token' }),
    }));
    expect(first.status).toBe(200);
    await expect(first.json()).resolves.toMatchObject({ claimed: true });

    const second = await fixture.object.fetch(new Request('https://do.internal/cache/claim', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url, token: 'follower-token' }),
    }));
    expect(second.status).toBe(202);
    await expect(second.json()).resolves.toMatchObject({ claimed: false });

    const wrongRelease = await fixture.object.fetch(new Request('https://do.internal/cache/release', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url, token: 'follower-token' }),
    }));
    await expect(wrongRelease.json()).resolves.toMatchObject({ released: false });

    const release = await fixture.object.fetch(new Request('https://do.internal/cache/release', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url, token: 'leader-token' }),
    }));
    await expect(release.json()).resolves.toMatchObject({ released: true });

    const retry = await fixture.object.fetch(new Request('https://do.internal/cache/claim', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url, token: 'follower-token' }),
    }));
    await expect(retry.json()).resolves.toMatchObject({ claimed: true });
  });

  it('rejects cross-host, non-DASH, and oversized cache entries', async () => {
    const fixture = makeObject();
    await fixture.object.fetch(new Request('https://do.internal/session', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(sessionBody),
    }));
    const invalidEntries: Array<[string, string]> = [
      ['https://evil.example.net/seg.m4s', '4'],
      ['https://media.example.com/movie.mp4', '4'],
      ['https://media.example.com/large.m4s', String(4 * 1024 * 1024 + 1)],
    ];
    for (const [url, length] of invalidEntries) {
      const response = await fixture.object.fetch(new Request('https://do.internal/cache', {
        method: 'POST',
        headers: { 'content-type': 'video/iso.segment', 'content-length': length, 'x-cache-url': url },
        body: 'data',
      }));
      expect(response.status).toBe(400);
    }
  });

  it('rejects unsupported provider identifiers', async () => {
    const fixture = makeObject();
    const response = await fixture.object.fetch(new Request('https://do.internal/session', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...sessionBody, provider: 'arbitrary-provider' }),
    }));
    expect(response.status).toBe(400);
  });

  it('enforces the subtitle limit after merging legacy and list fields', async () => {
    const fixture = makeObject('media.example.com, captions.example.net');
    const subtitles = Array.from({ length: 16 }, (_, index) => ({
      url: `https://captions.example.net/track-${index}.vtt`,
      lang: 'en',
      label: `Track ${index}`,
    }));
    const response = await fixture.object.fetch(new Request('https://do.internal/session', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...sessionBody,
        subtitle: 'https://captions.example.net/legacy.vtt',
        subtitles,
      }),
    }));
    expect(response.status).toBe(400);
  });

  it('rejects CR/LF header injection and out-of-range quality values', async () => {
    const fixture = makeObject();
    for (const body of [
      { ...sessionBody, headers: [['Referer', 'https://media.example.com/\r\nHost: evil.example']] },
      { ...sessionBody, max_height: 99999 },
    ]) {
      const response = await fixture.object.fetch(new Request('https://do.internal/session', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      }));
      expect(response.status).toBe(400);
    }
  });

});


describe('playback session registry Durable Object', () => {
  function makeRegistry() {
    const values = new Map<string, unknown>();
    const deleted: string[] = [];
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
    const object = new PlaybackSessionRegistryDurableObject(state, {
      PLAYBACK_SESSIONS: {
        idFromName: (name: string) => name,
        get: (id: unknown) => ({
          fetch: async (_input: Request | string, init?: RequestInit) => {
            if (init?.method === 'DELETE') deleted.push(String(id));
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          },
        }),
      },
    });
    return { object, values, deleted };
  }

  const register = (object: PlaybackSessionRegistryDurableObject, sessionId: string) =>
    object.fetch(new Request('https://registry.internal/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: sessionId }),
    }));

  it('enforces the Rust eight-session cap and deletes the least-recently-active session', async () => {
    const fixture = makeRegistry();
    const ids = Array.from({ length: 9 }, (_, index) => index.toString(16).padStart(32, '0'));
    for (const id of ids.slice(0, 8)) expect((await register(fixture.object, id)).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 2));
    const touch = await fixture.object.fetch(new Request('https://registry.internal/touch', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: ids[0]! }),
    }));
    expect(touch.status).toBe(200);
    const ninth = await register(fixture.object, ids[8]!);
    expect(ninth.status).toBe(200);
    const result = await ninth.json() as { active_sessions: number; evicted: number };
    expect(result).toMatchObject({ active_sessions: 8, evicted: 1 });
    expect(fixture.deleted).toEqual([ids[1]!]);
    const active = fixture.values.get('sessions:v1') as Array<{ session_id: string }>;
    expect(active.map((entry) => entry.session_id)).not.toContain(ids[1]!);
    expect(active.map((entry) => entry.session_id)).toContain(ids[0]!);
  });

  it('rejects touches for sessions that are not registered', async () => {
    const fixture = makeRegistry();
    const response = await fixture.object.fetch(new Request('https://registry.internal/touch', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 'f'.repeat(32) }),
    }));
    expect(response.status).toBe(404);
  });

  it('removes a session from the registry explicitly', async () => {
    const fixture = makeRegistry();
    const id = 'a'.repeat(32);
    await register(fixture.object, id);
    const response = await fixture.object.fetch(new Request('https://registry.internal/remove', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: id }),
    }));
    expect(response.status).toBe(200);
    expect(fixture.values.get('sessions:v1')).toEqual([]);
  });
});
