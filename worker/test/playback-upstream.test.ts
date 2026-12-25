import { describe, expect, it, vi } from 'vitest';
import { buildPlaybackRequestHeaders, fetchPlaybackUpstream } from '../src/playback-upstream';
import type { PlaybackSessionRecord } from '../src/playback-session';
import type { ResolvedPlaybackTarget } from '../src/playback-path';

const session: PlaybackSessionRecord = {
  provider: 'moviebox',
  source_url: 'https://media.example.com/master.m3u8',
  subtitle: null,
  target_host: 'media.example.com',
  headers: [
    ['user-agent', 'NovaFlix test'],
    ['referer', 'https://provider.example/'],
    ['x-client-token', 'secret-token'],
  ],
  subtitle_urls: ['https://captions.example.net/en.vtt'],
  subtitles: [],
  source_label: 'Test',
  max_height: null,
  created_at: 1,
  last_activity_at: 1,
};

const media: ResolvedPlaybackTarget = {
  url: 'https://media.example.com/video.m4s',
  host: 'media.example.com',
  kind: 'media',
};
const subtitle: ResolvedPlaybackTarget = {
  url: 'https://captions.example.net/en.vtt',
  host: 'captions.example.net',
  kind: 'subtitle',
};

describe('playback upstream request policy', () => {
  it('forwards all session headers only to the pinned media host', () => {
    const headers = buildPlaybackRequestHeaders(session, media, 'bytes=0-99');
    expect(headers?.get('x-client-token')).toBe('secret-token');
    expect(headers?.get('range')).toBe('bytes=0-99');
    expect(headers?.get('user-agent')).toBe('NovaFlix test');
  });

  it('limits cross-host subtitle requests to User-Agent and Referer', () => {
    const headers = buildPlaybackRequestHeaders(session, subtitle);
    expect(headers?.get('user-agent')).toBe('NovaFlix test');
    expect(headers?.get('referer')).toBe('https://provider.example/');
    expect(headers?.has('x-client-token')).toBe(false);
  });

  it('rejects malformed, multi-range, and unsafe byte ranges', () => {
    for (const range of ['bytes=-50', 'bytes=0-1,4-5', 'bytes=abc-4', 'bytes=5-2', 'bytes=0-'.padEnd(140, '1')]) {
      expect(buildPlaybackRequestHeaders(session, media, range)).toBeNull();
    }
  });

  it('uses manual redirect mode and streams a successful upstream response', async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.redirect).toBe('manual');
      expect(init?.method).toBe('GET');
      return new Response('segment bytes', {
        status: 206,
        headers: {
          'content-type': 'video/mp4',
          'content-range': 'bytes 0-12/100',
          'set-cookie': 'must-not-be-forwarded',
          'x-internal-debug': 'hidden',
        },
      });
    });
    const result = await fetchPlaybackUpstream(session, media, 'GET', 'bytes=0-12', fetcher);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.response.status).toBe(206);
    expect(result.headers.get('content-type')).toBe('video/mp4');
    expect(result.headers.get('content-range')).toBe('bytes 0-12/100');
    expect(result.headers.has('set-cookie')).toBe(false);
    expect(result.headers.has('x-internal-debug')).toBe(false);
    expect(await result.response.text()).toBe('segment bytes');
  });

  it('does not follow upstream redirects', async () => {
    const fetcher = vi.fn(async () => new Response(null, {
      status: 302,
      headers: { location: 'https://attacker.example/redirect' },
    }));
    const result = await fetchPlaybackUpstream(session, media, 'GET', undefined, fetcher);
    expect(result).toEqual({
      ok: false,
      status: 502,
      error: 'Upstream redirects are not permitted.',
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('returns a gateway error for fetch failures and timeout errors', async () => {
    const fetcher = vi.fn(async () => { throw new Error('network failure'); });
    const result = await fetchPlaybackUpstream(session, media, 'HEAD', undefined, fetcher);
    expect(result).toEqual({
      ok: false,
      status: 502,
      error: 'Upstream request failed or timed out.',
    });
  });


  it('converts an elapsed upstream timeout signal into a generic gateway error', async () => {
    const timeoutSignal = AbortSignal.abort(new DOMException('internal timeout detail', 'TimeoutError'));
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeoutSignal);
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.signal).toBe(timeoutSignal);
      throw timeoutSignal.reason;
    });
    try {
      const result = await fetchPlaybackUpstream(session, media, 'GET', undefined, fetcher);
      expect(result).toEqual({
        ok: false,
        status: 502,
        error: 'Upstream request failed or timed out.',
      });
      expect(fetcher).toHaveBeenCalledOnce();
    } finally {
      timeout.mockRestore();
    }
  });

  it('rejects invalid ranges before making an upstream request', async () => {
    const fetcher = vi.fn(async () => new Response('unexpected'));
    const result = await fetchPlaybackUpstream(session, media, 'GET', 'bytes=0-1,5-9', fetcher);
    expect(result.ok).toBe(false);
    expect(fetcher).not.toHaveBeenCalled();
  });
});
