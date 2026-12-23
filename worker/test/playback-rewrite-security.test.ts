import { describe, expect, it } from 'vitest';
import { rewriteHlsPlaylist, isRewrittenPlaybackUrlAllowed } from '../src/playback-rewrite';
import type { PlaybackSessionRecord } from '../src/playback-session';

const session = {
  target_host: 'media.example.com',
  subtitle_urls: ['https://captions.example.net/en.vtt'],
} satisfies Pick<PlaybackSessionRecord, 'target_host' | 'subtitle_urls'>;

describe('rewritten playback URL authorization boundary', () => {
  it('allows media references on the pinned host', () => {
    const playlist = rewriteHlsPlaylist(
      '#EXTM3U\nsegment-001.ts',
      '/api/playback/session-id',
      'https://media.example.com/live/index.m3u8',
    );
    const path = playlist.split('\n').find((line) => line.includes('/https/'));
    expect(path).toBe('/api/playback/session-id/https/media.example.com/live/segment-001.ts');
    expect(isRewrittenPlaybackUrlAllowed((path ?? '').slice('/api/playback/session-id'.length), session)).toBe(true);
  });

  it('rejects a rewritten HLS reference on an unregistered CDN host', () => {
    const playlist = rewriteHlsPlaylist(
      '#EXTM3U\n//unregistered.example.net/segment.ts',
      '/api/playback/session-id',
      'https://media.example.com/live/index.m3u8',
    );
    const path = playlist.split('\n').find((line) => line.includes('/https/'));
    expect(path).toBe('/api/playback/session-id/https/unregistered.example.net/segment.ts');
    expect(isRewrittenPlaybackUrlAllowed((path ?? '').slice('/api/playback/session-id'.length), session)).toBe(false);
  });

  it('allows subtitle references only when their host was registered at session creation', () => {
    const registered = '/sub/https%3A%2F%2Fcaptions.example.net%2Fen.vtt';
    const unregistered = '/sub/https%3A%2F%2Funregistered.example.net%2Fen.vtt';
    expect(isRewrittenPlaybackUrlAllowed(registered, session)).toBe(true);
    expect(isRewrittenPlaybackUrlAllowed(unregistered, session)).toBe(false);
  });
});
