import { describe, expect, it } from 'vitest';
import { filterDashRepresentations, rewriteDashManifest, rewriteHlsPlaylist, rewritePlaybackManifest } from '../src/playback-rewrite';

describe('DASH manifest rewriting', () => {
  it('rewrites pinned absolute URLs while preserving relative templates and foreign URLs', () => {
    const input = '<MPD><Period><Representation id="v"><BaseURL>https://media.example.com/a.mp4</BaseURL><SegmentTemplate initialization="https://media.example.com/init.m4s" media="seg_$Number$.m4s"/></Representation><Location>https://other.example.net/file</Location></Period></MPD>';
    const out = rewriteDashManifest(input, '/api/playback/SID', 'media.example.com');
    expect(out).toContain('/api/playback/SID/https/media.example.com/a.mp4');
    expect(out).toContain('/api/playback/SID/https/media.example.com/init.m4s');
    expect(out).toContain('media="seg_$Number$.m4s"');
    expect(out).toContain('https://other.example.net/file');
  });

  it('expands bare codec brands but leaves complete codec strings alone', () => {
    const input = '<MPD><Period><AdaptationSet codecs="hev1"><Representation codecs="avc1"/></AdaptationSet><AdaptationSet codecs="hev1.2.4.L153.90"/></Period></MPD>';
    const out = rewriteDashManifest(input, '/p', 'media.example.com');
    expect(out).toContain('codecs="hev1.1.6.L93.B0"');
    expect(out).toContain('codecs="avc1.64001F"');
    expect(out).toContain('codecs="hev1.2.4.L153.90"');
  });

  it('adds a proxied subtitle adaptation set with a type inferred from its URL', () => {
    const out = rewriteDashManifest('<MPD><Period></Period></MPD>', '/p', 'media.example.com', ['https://captions.example.net/en.vtt?sig=abc']);
    expect(out).toContain('mimeType="text/vtt"');
    expect(out).toContain('/p/sub/https%3A%2F%2Fcaptions.example.net%2Fen.vtt%3Fsig%3Dabc');
  });

  it('filters representations above the cap and keeps audio-only representations', () => {
    const input = '<MPD><Representation id="low" height="360"/><Representation id="high" height="1080"/><Representation id="audio" bandwidth="128000"/></MPD>';
    const out = filterDashRepresentations(input, 480);
    expect(out).toContain('id="low"');
    expect(out).not.toContain('id="high"');
    expect(out).toContain('id="audio"');
  });

  it('removes complete nested representation blocks without truncating child elements', () => {
    const input = '<MPD><Representation id="keep" height="360"><BaseURL>low.mp4</BaseURL><SegmentTemplate media="low-$Number$.m4s"/></Representation><Representation id="drop" height="1080"><BaseURL>high.mp4</BaseURL><SegmentTemplate media="high-$Number$.m4s"/></Representation></MPD>';
    const out = filterDashRepresentations(input, 480);
    expect(out).toContain('<BaseURL>low.mp4</BaseURL>');
    expect(out).not.toContain('id="drop"');
    expect(out).not.toContain('high-$Number
    const input = '<MPD><Representation id="720" height="720"/><Representation id="1080" height="1080"/></MPD>';
    const out = filterDashRepresentations(input, 360);
    expect(out).toContain('id="720"');
    expect(out).not.toContain('id="1080"');
  });

  it('rejects oversized manifests', () => {
    expect(() => rewriteDashManifest('x'.repeat(2_000_001), '/p', 'media.example.com')).toThrow();
  });
});

describe('HLS playlist rewriting', () => {
  it('rewrites relative variants and segments against the playlist URL', () => {
    const input = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nvideo/720/index.m3u8\n#EXTINF:4,\nseg-001.ts\n';
    const out = rewriteHlsPlaylist(input, '/api/playback/SID', 'https://media.example.com/master/list.m3u8?token=x');
    expect(out).toContain('/api/playback/SID/https/media.example.com/master/video/720/index.m3u8');
    expect(out).toContain('/api/playback/SID/https/media.example.com/master/seg-001.ts');
  });

  it('rewrites URI attributes and absolute/protocol-relative references', () => {
    const input = '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="keys/key.bin"\n//cdn.example.net/chunk.ts\nhttps://media.example.com/segment.ts?sig=1';
    const out = rewriteHlsPlaylist(input, '/p', 'https://media.example.com/live/index.m3u8');
    expect(out).toContain('URI="/p/https/media.example.com/live/keys/key.bin"');
    expect(out).toContain('/p/https/cdn.example.net/chunk.ts');
    expect(out).toContain('/p/https/media.example.com/segment.ts?sig=1');
  });

  it('preserves data URIs and non-HTTP schemes', () => {
    const input = '#EXTM3U\ndata:application/octet-stream;base64,AAAA\nskd://license.example/key';
    const out = rewriteHlsPlaylist(input, '/p', 'https://media.example.com/index.m3u8');
    expect(out).toContain('data:application/octet-stream;base64,AAAA');
    expect(out).toContain('skd://license.example/key');
  });

  it('rejects invalid bases and oversized playlists', () => {
    expect(() => rewriteHlsPlaylist('#EXTM3U', '/p', 'file:///tmp/list')).toThrow();
    expect(() => rewriteHlsPlaylist('x'.repeat(2_000_001), '/p', 'https://media.example.com/a.m3u8')).toThrow();
  });
});
describe('playback manifest dispatch', () => {
  it('selects HLS rewriting and its browser MIME type by URL extension', () => {
    const result = rewritePlaybackManifest('#EXTM3U\nsegment.ts', 'https://media.example.com/live/index.m3u8', '/p', {
      target_host: 'media.example.com', subtitle_urls: [], max_height: null,
    });
    expect(result?.contentType).toBe('application/vnd.apple.mpegurl');
    expect(result?.body).toContain('/p/https/media.example.com/live/segment.ts');
  });

  it('selects DASH rewriting and its browser MIME type by URL extension', () => {
    const result = rewritePlaybackManifest('<MPD><Period><BaseURL>https://media.example.com/a.mp4</BaseURL></Period></MPD>', 'https://media.example.com/manifest.mpd', '/p', {
      target_host: 'media.example.com', subtitle_urls: [], max_height: null,
    });
    expect(result?.contentType).toBe('application/dash+xml');
    expect(result?.body).toContain('/p/https/media.example.com/a.mp4');
  });

  it('does not rewrite non-manifest targets', () => {
    expect(rewritePlaybackManifest('bytes', 'https://media.example.com/video.mp4', '/p', {
      target_host: 'media.example.com', subtitle_urls: [], max_height: null,
    })).toBeNull();
  });
});
);
    expect(out).toContain('</Representation></MPD>');
  });

  it('keeps the smallest video representation when the cap is below every available height', () => {
    const input = '<MPD><Representation id="720" height="720"/><Representation id="1080" height="1080"/></MPD>';
    const out = filterDashRepresentations(input, 360);
    expect(out).toContain('id="720"');
    expect(out).not.toContain('id="1080"');
  });

  it('rejects oversized manifests', () => {
    expect(() => rewriteDashManifest('x'.repeat(2_000_001), '/p', 'media.example.com')).toThrow();
  });
});

describe('HLS playlist rewriting', () => {
  it('rewrites relative variants and segments against the playlist URL', () => {
    const input = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nvideo/720/index.m3u8\n#EXTINF:4,\nseg-001.ts\n';
    const out = rewriteHlsPlaylist(input, '/api/playback/SID', 'https://media.example.com/master/list.m3u8?token=x');
    expect(out).toContain('/api/playback/SID/https/media.example.com/master/video/720/index.m3u8');
    expect(out).toContain('/api/playback/SID/https/media.example.com/master/seg-001.ts');
  });

  it('rewrites URI attributes and absolute/protocol-relative references', () => {
    const input = '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="keys/key.bin"\n//cdn.example.net/chunk.ts\nhttps://media.example.com/segment.ts?sig=1';
    const out = rewriteHlsPlaylist(input, '/p', 'https://media.example.com/live/index.m3u8');
    expect(out).toContain('URI="/p/https/media.example.com/live/keys/key.bin"');
    expect(out).toContain('/p/https/cdn.example.net/chunk.ts');
    expect(out).toContain('/p/https/media.example.com/segment.ts?sig=1');
  });

  it('preserves data URIs and non-HTTP schemes', () => {
    const input = '#EXTM3U\ndata:application/octet-stream;base64,AAAA\nskd://license.example/key';
    const out = rewriteHlsPlaylist(input, '/p', 'https://media.example.com/index.m3u8');
    expect(out).toContain('data:application/octet-stream;base64,AAAA');
    expect(out).toContain('skd://license.example/key');
  });

  it('rejects invalid bases and oversized playlists', () => {
    expect(() => rewriteHlsPlaylist('#EXTM3U', '/p', 'file:///tmp/list')).toThrow();
    expect(() => rewriteHlsPlaylist('x'.repeat(2_000_001), '/p', 'https://media.example.com/a.m3u8')).toThrow();
  });
});
describe('playback manifest dispatch', () => {
  it('selects HLS rewriting and its browser MIME type by URL extension', () => {
    const result = rewritePlaybackManifest('#EXTM3U\nsegment.ts', 'https://media.example.com/live/index.m3u8', '/p', {
      target_host: 'media.example.com', subtitle_urls: [], max_height: null,
    });
    expect(result?.contentType).toBe('application/vnd.apple.mpegurl');
    expect(result?.body).toContain('/p/https/media.example.com/live/segment.ts');
  });

  it('selects DASH rewriting and its browser MIME type by URL extension', () => {
    const result = rewritePlaybackManifest('<MPD><Period><BaseURL>https://media.example.com/a.mp4</BaseURL></Period></MPD>', 'https://media.example.com/manifest.mpd', '/p', {
      target_host: 'media.example.com', subtitle_urls: [], max_height: null,
    });
    expect(result?.contentType).toBe('application/dash+xml');
    expect(result?.body).toContain('/p/https/media.example.com/a.mp4');
  });

  it('does not rewrite non-manifest targets', () => {
    expect(rewritePlaybackManifest('bytes', 'https://media.example.com/video.mp4', '/p', {
      target_host: 'media.example.com', subtitle_urls: [], max_height: null,
    })).toBeNull();
  });
});
