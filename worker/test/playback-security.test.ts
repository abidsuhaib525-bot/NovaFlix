import { describe, expect, it } from 'vitest';
import { isPlaybackHostAllowed, validatePlaybackSource } from '../src/playback-security';

const allowlist = 'media.example.com, captions.example.net';

describe('playback source validation', () => {
  it('accepts an exact allowlisted HTTPS hostname', () => {
    expect(validatePlaybackSource('https://media.example.com/dash/master.mpd?sig=abc', allowlist))
      .toBe('https://media.example.com/dash/master.mpd?sig=abc');
  });

  it('normalizes hostname case and a trailing DNS dot', () => {
    expect(isPlaybackHostAllowed('https://MEDIA.EXAMPLE.COM./file.m3u8', allowlist)).toBe(true);
  });

  it.each([
    'http://media.example.com/file.m3u8',
    'https://media.example.com:8443/file.m3u8',
    'https://user:pass@media.example.com/file.m3u8',
    'https://media.example.com.evil.invalid/file.m3u8',
    'https://evil.example.com/file.m3u8',
    'https://127.0.0.1/file.m3u8',
    'https://10.0.0.8/file.m3u8',
    'https://169.254.169.254/latest/meta-data',
    'https://[::1]/file.m3u8',
    'https://localhost/file.m3u8',
    'https://router.local/file.m3u8',
    'file:///etc/passwd',
  ])('rejects unsafe or unapproved URL %s', (url) => {
    expect(validatePlaybackSource(url, allowlist)).toBeNull();
  });

  it('rejects missing and malformed allowlists', () => {
    expect(validatePlaybackSource('https://media.example.com/file.m3u8', '')).toBeNull();
    expect(validatePlaybackSource('https://media.example.com/file.m3u8', ', ,')).toBeNull();
  });

  it('rejects non-string and oversized input', () => {
    expect(validatePlaybackSource(null, allowlist)).toBeNull();
    expect(validatePlaybackSource('x'.repeat(4097), allowlist)).toBeNull();
  });
});
