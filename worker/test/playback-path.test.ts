import { describe, expect, it } from 'vitest';
import { resolvePlaybackTarget } from '../src/playback-path';
import type { PlaybackSessionRecord } from '../src/playback-session';

const session = {
  target_host: 'media.example.com',
  subtitle_urls: ['https://captions.example.net/en.vtt'],
} satisfies Pick<PlaybackSessionRecord, 'target_host' | 'subtitle_urls'>;

describe('playback proxy path resolution', () => {
  it('reconstructs an HTTPS media URL and preserves its query string', () => {
    expect(resolvePlaybackTarget(
      '/https/media.example.com/dash/index.mpd?token=abc&expires=123',
      session,
    )).toEqual({
      url: 'https://media.example.com/dash/index.mpd?token=abc&expires=123',
      host: 'media.example.com',
      kind: 'media',
    });
  });

  it('resolves registered subtitle URLs from the encoded subtitle route', () => {
    expect(resolvePlaybackTarget(
      '/sub/https%3A%2F%2Fcaptions.example.net%2Fen.vtt%3Fsig%3Dabc',
      session,
    )).toEqual({
      url: 'https://captions.example.net/en.vtt?sig=abc',
      host: 'captions.example.net',
      kind: 'subtitle',
    });
  });

  it('allows only the session media host and registered subtitle hosts', () => {
    expect(resolvePlaybackTarget('/https/evil.example.net/seg.m4s', session)).toBeNull();
    expect(resolvePlaybackTarget('/https/captions.example.net/other.vtt', session)).not.toBeNull();
    expect(resolvePlaybackTarget('/https/media.example.com/seg.m4s', session)).not.toBeNull();
  });

  it('rejects HTTP, credentials, custom ports, IP literals, and local targets', () => {
    for (const path of [
      '/http/media.example.com/file.mp4',
      '/https/user@media.example.com/file.mp4',
      '/https/media.example.com:8443/file.mp4',
      '/https/127.0.0.1/file.mp4',
      '/https/localhost/file.mp4',
    ]) {
      expect(resolvePlaybackTarget(path, session), path).toBeNull();
    }
  });

  it('rejects malformed encodings, unsupported shapes, and oversized paths', () => {
    expect(resolvePlaybackTarget('/sub/%E0%A4%A', session)).toBeNull();
    expect(resolvePlaybackTarget('/ftp/media.example.com/file', session)).toBeNull();
    expect(resolvePlaybackTarget('/anything/else', session)).toBeNull();
    expect(resolvePlaybackTarget(`/https/media.example.com/${'x'.repeat(8200)}`, session)).toBeNull();
  });

  it('does not treat a lookalike hostname as an allowed session host', () => {
    expect(resolvePlaybackTarget('/https/media.example.com.evil.net/seg.m4s', session)).toBeNull();
  });
});
