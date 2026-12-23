import { describe, expect, it, vi } from 'vitest';
import { handlePlaybackProxyRequest } from '../src/playback-handler';
import type { PlaybackSessionRecord } from '../src/playback-session';

const session: PlaybackSessionRecord = {
  provider: 'moviebox',
  source_url: 'https://media.example.com/master/index.m3u8?sig=abc',
  subtitle: 'https://captions.example.net/en.vtt',
  target_host: 'media.example.com',
  headers: [['user-agent', 'NovaFlix test'], ['x-client-token', 'private-token']],
  subtitle_urls: ['https://captions.example.net/en.vtt'],
  subtitles: [{ url: 'https://captions.example.net/en.vtt', lang: 'en', label: 'English' }],
  source_label: 'MovieBox',
  max_height: null,
  created_at: 1,
  last_activity_at: 1,
};
const proxyBase = '/api/playback/session-id';

describe('composed playback proxy handler', () => {
  it('rejects unsupported methods before making an upstream request', async () => {
    const fetcher = vi.fn(async () => new Response('unexpected'));
    const response = await handlePlaybackProxyRequest(
      'POST', '/https/media.example.com/video.mp4', undefined, session, proxyBase, fetcher,
    );
    expect(response.status).toBe(405);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('rejects unregistered media hosts before making an upstream request', async () => {
    const fetcher = vi.fn(async () => new Response('unexpected'));
    const response = await handlePlaybackProxyRequest(
      'GET', '/https/evil.example.net/video.mp4', undefined, session, proxyBase, fetcher,
    );
    expect(response.status).toBe(403);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('rewrites bounded HLS manifests using the current session prefix', async () => {
    const fetcher = vi.fn(async () => new Response('#EXTM3U\n#EXTINF:4,\nsegment-1.ts\n', {
      status: 200,
      headers: { 'content-type': 'text/plain' },
    }));
    const response = await handlePlaybackProxyRequest(
      'GET', '/https/media.example.com/master/index.m3u8?sig=abc', undefined,
      session, proxyBase, fetcher,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/vnd.apple.mpegurl');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.text()).toContain(
      '/api/playback/session-id/https/media.example.com/master/segment-1.ts',
    );
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('rejects manifest range requests', async () => {
    const fetcher = vi.fn(async () => new Response('#EXTM3U'));
    const response = await handlePlaybackProxyRequest(
      'GET', '/https/media.example.com/master/index.m3u8', 'bytes=0-10',
      session, proxyBase, fetcher,
    );
    expect(response.status).toBe(400);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('preserves streaming media responses and safe range headers', async () => {
    const fetcher = vi.fn(async () => new Response('segment bytes', {
      status: 206,
      headers: {
        'content-type': 'video/mp4',
        'content-range': 'bytes 0-12/100',
        'content-length': '13',
      },
    }));
    const response = await handlePlaybackProxyRequest(
      'GET', '/https/media.example.com/video.mp4', 'bytes=0-12',
      session, proxyBase, fetcher,
    );
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe('bytes 0-12/100');
    expect(response.headers.get('content-length')).toBe('13');
    expect(await response.text()).toBe('segment bytes');
  });

  it('forces the expected subtitle MIME type and does not forward media credentials to subtitle hosts', async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(headers.has('x-client-token')).toBe(false);
      return new Response('WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHello', {
        headers: { 'content-type': 'application/octet-stream' },
      });
    });
    const response = await handlePlaybackProxyRequest(
      'GET', '/sub/' + encodeURIComponent('https://captions.example.net/en.vtt'),
      undefined, session, proxyBase, fetcher,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/vtt; charset=utf-8');
    expect(await response.text()).toContain('WEBVTT');
  });

  it('rejects oversized manifests without returning partial content', async () => {
    const fetcher = vi.fn(async () => new Response('x'.repeat(2_000_001)));
    const response = await handlePlaybackProxyRequest(
      'GET', '/https/media.example.com/master/index.m3u8', undefined,
      session, proxyBase, fetcher,
    );
    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toMatchObject({ kind: 'upstream' });
  });

  it('reassembles a large DASH segment from validated parallel byte ranges', async () => {
    const segment = new Uint8Array(220_000);
    for (let index = 0; index < segment.length; index++) segment[index] = index % 251;
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const range = new Headers(init?.headers).get('range');
      const match = range?.match(/^bytes=(\d+)-(\d+)$/);
      if (!match) throw new Error('Expected a byte range');
      const start = Number(match[1]);
      const end = Math.min(Number(match[2]), segment.length - 1);
      const chunk = segment.slice(start, end + 1);
      return new Response(chunk.buffer as ArrayBuffer, {
        status: 206,
        headers: {
          'content-range': `bytes ${start}-${end}/${segment.length}`,
          'content-length': String(chunk.byteLength),
          'content-type': 'application/octet-stream',
        },
      });
    });
    const response = await handlePlaybackProxyRequest(
      'GET', '/https/media.example.com/dash/segment-1.m4s', undefined,
      session, proxyBase, fetcher,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('video/iso.segment');
    expect(response.headers.get('content-length')).toBe(String(segment.length));
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(segment);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('rejects segments that would exceed the Worker external-subrequest budget', async () => {
    const fetcher = vi.fn(async () => new Response(new Uint8Array(95 * 1024).buffer as ArrayBuffer, {
      status: 206,
      headers: {
        'content-range': `bytes 0-${95 * 1024 - 1}/${95 * 1024 * 50 + 1}`,
        'content-length': String(95 * 1024),
      },
    }));
    const response = await handlePlaybackProxyRequest(
      'GET', '/https/media.example.com/dash/large-segment.m4s', undefined,
      session, proxyBase, fetcher,
    );
    expect(response.status).toBe(502);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('rejects inconsistent DASH range responses instead of serving corrupted media', async () => {
    const fetcher = vi.fn(async () => new Response(new Uint8Array(100).buffer as ArrayBuffer, {
      status: 206,
      headers: { 'content-range': 'bytes 0-99/200000', 'content-length': '100' },
    }));
    const response = await handlePlaybackProxyRequest(
      'GET', '/https/media.example.com/dash/segment-1.m4s', undefined,
      session, proxyBase, fetcher,
    );
    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toMatchObject({ kind: 'upstream' });
  });

  it('deduplicates concurrent requests for the same DASH segment', async () => {
    let lockHeld = false;
    let cachedBytes: Uint8Array | null = null;
    const cache = {
      get: async () => cachedBytes
        ? new Response(cachedBytes.slice().buffer as ArrayBuffer, {
            headers: { 'content-type': 'video/iso.segment', 'content-length': String(cachedBytes.byteLength) },
          })
        : new Response(null, { status: 404 }),
      claim: async () => {
        if (lockHeld) return false;
        lockHeld = true;
        return true;
      },
      release: async () => { lockHeld = false; },
      put: async (_url: string, _contentType: string, body: Uint8Array) => { cachedBytes = body.slice(); },
    };
    const fetcher = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return new Response('segment-data', {
        status: 200,
        headers: { 'content-length': '12', 'content-type': 'application/octet-stream' },
      });
    });
    const request = () => handlePlaybackProxyRequest(
      'GET', '/https/media.example.com/dash/segment-1.m4s', undefined,
      session, proxyBase, fetcher, cache,
    );
    const [first, second] = await Promise.all([request(), request()]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(await first.text()).toBe('segment-data');
    expect(await second.text()).toBe('segment-data');
    expect(fetcher).toHaveBeenCalledOnce();
    expect(lockHeld).toBe(false);
  });

  it('returns an empty body for HEAD while preserving response metadata', async () => {
    const fetcher = vi.fn(async () => new Response(null, {
      status: 200,
      headers: { 'content-type': 'video/mp4', 'content-length': '123' },
    }));
    const response = await handlePlaybackProxyRequest(
      'HEAD', '/https/media.example.com/video.mp4', undefined,
      session, proxyBase, fetcher,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe('123');
    expect(await response.text()).toBe('');
  });
});
