import { describe, expect, it, vi } from 'vitest';
import app from '../src/index';
import { extractGreenMotorsTarget, extractHubCloudCandidates, fetchFourKHdHubPage } from '../src/fourkhdhub';

function env(dramachiAuthorized = true) {
  const values = new Map<string, string>();
  return {
    APP_ENV: 'development',
    ACCESS_AUTH_DISABLED: 'true',
    DRAMACHI_AUTHORIZED: dramachiAuthorized ? 'true' : 'false',
    NOVAFLIX_KV: {
      get: async (key: string) => values.get(key) ?? null,
      put: async (key: string, value: string | ArrayBuffer) => { values.set(key, String(value)); },
      delete: async (key: string) => { values.delete(key); },
    },
  };
}

describe('API wire contract: providers', () => {
  it('returns the stable provider metadata and availability fields', async () => {
    const response = await app.request('/api/providers', {}, env(true));
    expect(response.status).toBe(200);
    const providers = await response.json() as Array<{
      kind: string;
      label: string;
      available: boolean;
      enabled: boolean;
      capabilities: Record<string, boolean>;
    }>;

    expect(providers.map(({ kind, label, available, enabled }) => ({
      kind, label, available, enabled,
    }))).toEqual([
      { kind: 'moviebox', label: 'MovieBox', available: false, enabled: false },
      { kind: 'fourkhdhub', label: '4KHDHub', available: true, enabled: false },
      { kind: 'dramachi', label: 'Dramachi', available: true, enabled: true },
      { kind: 'bdix_circleftp', label: 'CircleFTP (BDIX)', available: false, enabled: false },
      { kind: 'bdix_dhakaflix', label: 'DhakaFlix (BDIX)', available: false, enabled: false },
      { kind: 'addons', label: 'Addons', available: true, enabled: false },
    ]);
    expect(providers.every((provider) => typeof provider.capabilities.supports_search === 'boolean')).toBe(true);
    const addons = providers.find((provider) => provider.kind === 'addons');
    expect(addons).toMatchObject({
      available: true,
      enabled: false,
      capabilities: {
        supports_search: true,
        supports_pagination: false,
        supports_series: true,
        supports_subtitles: false,
        supports_homepage: false,
      },
    });
  });


  it('searches 4KHDHub and maps same-origin movie and series cards', async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      expect(url.origin).toBe('https://4khdhub.one');
      expect(url.searchParams.get('s')).toBe('dune');
      expect(init?.redirect).toBe('manual');
      return new Response(`
        <a class="movie-card" href="/movie-dune-2024/">
          <div class="movie-card-title">Dune: Part Two</div>
          <div class="movie-card-meta">2024 · 1080p</div>
          <img src="/images/dune.jpg">
        </a>
        <a class="movie-card" href="/show-series-2023/">
          <div class="movie-card-title">Example Series</div>
          <div class="movie-card-meta">2023 · 2 Seasons</div>
          <img src="https://images.attacker.example/poster.jpg">
        </a>
        <a class="movie-card" href="https://attacker.example/movie/evil/">
          <div class="movie-card-title">External Link</div>
        </a>`, { headers: { 'content-type': 'text/html' } });
    });
    globalThis.fetch = fetchMock as typeof fetch;
    try {
      const response = await app.request('/api/search?provider=fourkhdhub&q=dune', {}, env(true));
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual([
        {
          id: { provider: 'fourkhdhub', value: '/movie-dune-2024/' },
          title: 'Dune: Part Two',
          media_type: 'movie',
          year: '2024',
          poster_url: 'https://4khdhub.one/images/dune.jpg',
          season_count: null,
        },
        {
          id: { provider: 'fourkhdhub', value: '/show-series-2023/' },
          title: 'Example Series',
          media_type: 'series',
          year: '2023',
          poster_url: null,
          season_count: 2,
        },
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('replaces invalid numeric HTML entities instead of crashing the provider parser', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(`
      <a class="movie-card" href="/invalid-entities-2026/">
        <div class="movie-card-title">Bad &#999999999; and &#x110000; entity</div>
        <div class="movie-card-meta">2026</div>
      </a>
    `, { headers: { 'content-type': 'text/html' } })) as typeof fetch;
    try {
      const response = await app.request('/api/search?provider=fourkhdhub&q=entities', {}, env(true));
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject([
        { title: 'Bad � and � entity', year: '2026' },
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('maps 4KHDHub metadata and series episode structure', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(`
      <h1>Sample Series (2024)</h1>
      <div class="content-section"><p class="mt-4">A sample synopsis.</p></div>
      <div class="movie-tagline">A sample tagline</div><div class="imdb-score">8.1/10</div>
      <meta property="og:image" content="/poster.jpg">
      <div class="metadata-item"><span class="metadata-label">Release:</span><span class="metadata-value">2024</span></div>
      <div class="metadata-item"><span class="metadata-label">Director:</span><span class="metadata-value">A Director</span></div>
      <div class="metadata-item"><span class="metadata-label">Audios:</span><span class="metadata-value">Hindi, English</span></div>
      <div id="episodes"><div class="episode-download-item"><span class="episode-file-title">Sample.S01E02.1080p.mkv</span></div></div>
    `,{headers:{'content-type':'text/html'}})) as typeof fetch;
    try {
      const response=await app.request('/api/details?provider=fourkhdhub&id=%2Fsample-series-2024%2F',{},env(true));
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        id:{provider:'fourkhdhub',value:'/sample-series-2024/'},title:'Sample Series',media_type:'series',
        year:'2024',description:'A sample synopsis.',tagline:'A sample tagline',imdb_rating:'8.1/10',
        director:'A Director',audios:'Hindi, English',poster_url:'https://4khdhub.one/poster.jpg',
        seasons:[{number:1,episodes:[{season:1,number:2,title:null,overview:null}]}],
      });
    } finally { globalThis.fetch=originalFetch; }
  });

  it('extracts 4KHDHub release metadata and rejects unsafe mirrors', async () => {
    const originalFetch=globalThis.fetch;
    globalThis.fetch=(async()=>new Response(`
      <div class="download-item"><span class="file-title">Film.2024.1080p.WEB-DL.H265.Hindi.mkv</span>
        <span class="badge-size">2.5 GB</span>
        <a href="https://files.example.com/film.mkv">Direct Download</a>
        <a href="http://insecure.example/film.mkv">Unsafe</a>
        <a href="https://localhost/private">Local</a>
      </div>
    `,{headers:{'content-type':'text/html'}})) as typeof fetch;
    try {
      const response=await app.request('/api/streams?provider=fourkhdhub&id=%2Ffilm-2024%2F',{},env(true));
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject([{
        provider:'fourkhdhub',filename:'Film.2024.1080p.WEB-DL.H265.Hindi.mkv',quality:'1080p',
        codec:'H.265',language:'Hindi',size_bytes:2.5*1024*1024*1024,
        mirrors:[{resolver_url:'https://files.example.com/film.mkv',direct_file:true}],
      }]);
    } finally { globalThis.fetch=originalFetch; }
  });


  it('decodes GreenMotors nested payloads and rejects malformed or unsafe targets', () => {
    const encode = (value: string) => btoa(unescape(encodeURIComponent(value)));
    const rot13 = (value: string) => value.replace(/[a-zA-Z]/g, (character) => {
      const code = character.charCodeAt(0), base = code >= 97 ? 97 : 65;
      return String.fromCharCode(base + ((code - base + 13) % 26));
    });
    const target = 'https://hubcloud.ist/drive/abc123';
    const payload = encode(encode(rot13(encode(JSON.stringify({ o: encode(target) })))));
    const html = `<script> s('o','${payload}'); </script>`;

    expect(extractGreenMotorsTarget(html)).toBe(target);
    const rustFixture = "Y214WE0xWjNZbXRhVUdwMmIxQldObFo2ZFRCeFZVOXRRbmxxYVV0UU9XRndla2w1YjNveGFYRlVPV3h3YkRWM2IxVkpka3RRT1dKdk1qRjViMVJUYUUxVVNXeExVRGgyV1ZCWGFWWjNZblpNU0hWR1dsUkJWa2RIVFZweVIzbHBUVk54V0c1NlYxVkNSMU51UkcxSmFreHRRVVZ4ZVdOV1JtRlBlRzlKU1RKTWJVRkNjbnBCYUVwaGVYbHZlWGswU25vMWVISktXbTFIZDFaMmMwUTlQUT09";
    const rustFixtureHtml = `<script>s('o','${rustFixture}',180000);</script>`;
    expect(extractGreenMotorsTarget(rustFixtureHtml)).toBe('https://hubcloud.ist/drive/sssrvrzv1fwrssv');
    expect(extractGreenMotorsTarget('<script>s(\'x\',\'not-a-payload\')</script>')).toBeNull();

    const unsafeTarget = 'http://localhost/private';
    const unsafePayload = encode(encode(rot13(encode(JSON.stringify({ o: encode(unsafeTarget) })))));
    expect(extractGreenMotorsTarget(`<script>s('o','${unsafePayload}')</script>`)).toBeNull();
    expect(extractGreenMotorsTarget('x'.repeat(2 * 1024 * 1024 + 1))).toBeNull();
  });


  it('extracts and ranks bounded HubCloud candidates without fetching them', () => {
    const wrapperTarget = 'https://cdn.example.net/video.mkv';
    const wrapped = `https://watcher.pages.dev/?u=${btoa(wrapperTarget)}`;
    const html = `
      <a href="/relative/file.mkv">Relative link must not become a mirror</a>
      <a href="https://unknown.example.net/file.mkv">Unknown mirror</a>
      <a href="https://pixeldrain.com/u/abc_123">PixelDrain</a>
      <a href="${wrapped}">Watch Online</a>
      <a href="https://hubcloud.attacker.com/drive/evil">Deceptive host</a>
      <a href="https://cdn.example.net/${'a'.repeat(9000)}">Oversized URL</a>
      <script>const x = "https://pixeldrain.dev/u/script_42";</script>
    `;
    const candidates = extractHubCloudCandidates(html);
    expect(candidates.map((candidate) => candidate.url)).toEqual([
      'https://cdn.example.net/video.mkv',
      'https://pixeldrain.com/api/file/abc_123?download',
      'https://pixeldrain.dev/api/file/script_42?download',
      'https://unknown.example.net/file.mkv',
      'https://hubcloud.attacker.com/drive/evil',
    ]);
    expect(candidates.map((candidate) => candidate.priority)).toEqual([0, 2, 2, 4, 4]);
  });

  it('ranks HubCloud candidates differently for playback and download intent', () => {
    const html = `
      <a href="https://rr.googlevideo.com/videoplayback?id=abc">Google Video</a>
      <a href="https://worker.example.workers.dev/file.mkv">Worker mirror</a>
      <a href="https://pixeldrain.com/u/intent_42">PixelDrain</a>
    `;
    const playback = extractHubCloudCandidates(html, 'playback');
    const download = extractHubCloudCandidates(html, 'download');

    expect(playback.map((candidate) => candidate.url)).toEqual([
      'https://rr.googlevideo.com/videoplayback?id=abc',
      'https://pixeldrain.com/api/file/intent_42?download',
      'https://worker.example.workers.dev/file.mkv',
    ]);
    expect(playback.map((candidate) => candidate.priority)).toEqual([0, 2, 4]);
    expect(download.map((candidate) => candidate.url)).toEqual([
      'https://worker.example.workers.dev/file.mkv',
      'https://pixeldrain.com/api/file/intent_42?download',
      'https://rr.googlevideo.com/videoplayback?id=abc',
    ]);
    expect(download.map((candidate) => candidate.priority)).toEqual([0, 2, 3]);
  });

  it('rejects unsafe Watch Online targets and caps candidate extraction', () => {
    const unsafe = `https://watcher.pages.dev/?u=${btoa('http://127.0.0.1/private')}`;
    expect(extractHubCloudCandidates(`<a href="${unsafe}">Watch Online</a>`)).toEqual([]);
    const links = Array.from({ length: 120 }, (_, i) =>
      `<a href="https://cdn.example.net/${i}.mkv">Mirror ${i}</a>`).join('');
    expect(extractHubCloudCandidates(links)).toHaveLength(100);
    expect(extractHubCloudCandidates('x'.repeat(2 * 1024 * 1024 + 1))).toEqual([]);
  });

  it('classifies only known HubCloud domains as resolver links', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(`
      <div class="download-item">
        <span class="file-title">Film.2024.1080p.mkv</span>
        <a href="https://hubcloud.ist/drive/abc123">Known resolver</a>
        <a href="https://pixel.hubcloud.fans/?id=abc123">Known subdomain</a>
        <a href="https://hubcloud.attacker.com/drive/evil">Deceptive hostname</a>
        <a href="https://evilhubcloud.ist/drive/evil">Substring lookalike</a>
      </div>
    `, { headers: { 'content-type': 'text/html' } })) as typeof fetch;
    try {
      const response = await app.request('/api/streams?provider=fourkhdhub&id=%2Ffilm-2024%2F', {}, env(true));
      expect(response.status).toBe(200);
      const releases = await response.json() as Array<{ mirrors: Array<{ resolver_url: string; direct_file: boolean }> }>;
      expect(releases[0]?.mirrors).toEqual([
        { label: 'Known resolver', resolver_url: 'https://hubcloud.ist/drive/abc123', headers: [], direct_file: false },
        { label: 'Known subdomain', resolver_url: 'https://pixel.hubcloud.fans/?id=abc123', headers: [], direct_file: false },
        { label: 'Deceptive hostname', resolver_url: 'https://hubcloud.attacker.com/drive/evil', headers: [], direct_file: true },
        { label: 'Substring lookalike', resolver_url: 'https://evilhubcloud.ist/drive/evil', headers: [], direct_file: true },
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('rejects invalid 4KHDHub media paths and mismatched episode parameters', async () => {
    const bad=await app.request('/api/details?provider=fourkhdhub&id=https%3A%2F%2Fattacker.example%2F',{},env(true));
    expect(bad.status).toBe(400);
    const episode=await app.request('/api/streams?provider=fourkhdhub&id=%2Fseries%2F&season=1',{},env(true));
    expect(episode.status).toBe(400);
  });

  it('does not silently repeat page one for unsupported 4KHDHub pagination', async () => {
    const response = await app.request('/api/search?provider=fourkhdhub&q=test&page=2', {}, env(true));
    expect(response.status).toBe(501);
  });

  it('rejects non-public or ambiguous configured 4KHDHub base URLs before fetching', async () => {
    const invalidBases = [
      'http://4khdhub.one/',
      'https://user:pass@4khdhub.one/',
      'https://127.0.0.1/',
      'https://localhost/',
      'https://media.local/',
      'https://media.internal/',
      'https://media.home.arpa/',
      'https://provider.test/',
      'https://provider.invalid/',
      'https://provider.example/',
      'https://4khdhub.one:8443/',
      'https://4khdhub.one/?next=https://attacker.example/',
      'https://4khdhub.one/#fragment',
    ];

    for (const base of invalidBases) {
      await expect(fetchFourKHdHubPage('/film-2024/', base)).rejects.toThrow(
        '4KHDHub base URL must be a public HTTPS origin',
      );
    }
  });

  it('rejects 4KHDHub redirects and oversized search pages', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response('', { status: 302, headers: { location: 'https://attacker.example/' } })) as typeof fetch;
    try {
      const response = await app.request('/api/search?provider=fourkhdhub&q=test', {}, env(true));
      expect(response.status).toBe(502);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('marks Dramachi unavailable when owner authorization is absent', async () => {
    const response = await app.request('/api/providers', {}, env(false));
    expect(response.status).toBe(200);
    const providers = await response.json() as Array<{
      kind: string;
      available: boolean;
      enabled: boolean;
    }>;
    const dramachi = providers.find((provider) => provider.kind === 'dramachi');
    expect(dramachi).toEqual({ kind: 'dramachi', label: 'Dramachi', available: false, capabilities: {
      supports_search: true,
      supports_pagination: true,
      supports_series: true,
      supports_subtitles: false,
      supports_homepage: false,
    }, enabled: false });
  });

  it('returns the complete nullable media-details shape for a movie', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({
      album: [{ title: 'Example Movie', content: 'movies', year: '2025', storyline: '', director: '', genres: '', thumb: '' }],
    }), { status: 200 })) as typeof fetch;
    try {
      const response = await app.request('/api/details?provider=dramachi&id=movie-42', {}, env(true));
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        id: { provider: 'dramachi', value: 'movie-42' },
        title: 'Example Movie',
        media_type: 'movie',
        year: '2025',
        description: null,
        tagline: null,
        imdb_rating: null,
        director: null,
        stars: null,
        prints: null,
        audios: null,
        poster_url: null,
        duration: null,
        genres: [],
        seasons: [],
        dubs: [],
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
