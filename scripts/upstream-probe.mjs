#!/usr/bin/env node
/**
 * Live canary for the MovieBox upstream.
 *
 * Reads config/upstream.json and exercises the same requests the backend
 * makes: signed mobile BFF login + homepage + search, then the H5 detail,
 * player-domain and play endpoints. Exits non-zero on the first broken layer
 * with a readable reason so the GitHub Actions canary can alert and sync.
 */
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const CONFIG_PATH = resolve(process.env.UPSTREAM_CONFIG || 'config/upstream.json');
const config = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
const cfg = config.moviebox;
if (!cfg) {
  console.error('config/upstream.json is missing the "moviebox" section');
  process.exit(1);
}

const md5hex = (value) => createHash('md5').update(value).digest('hex');
const secret = Buffer.from(cfg.mobile_secret_hex, 'hex');

function randomHex(len) {
  return randomBytes(Math.ceil(len / 2)).toString('hex').slice(0, len);
}

function randomInt(max) {
  return Math.floor(Math.random() * max);
}

function buildCanonical(method, accept, contentType, url, body, ts) {
  const parsed = new URL(url);
  const params = [...parsed.searchParams.entries()].sort((a, b) =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0,
  );
  const query = params.map(([k, v]) => `${k}=${v}`).join('&');
  const canonicalUrl = parsed.pathname + (query ? `?${query}` : '');
  const bodyLength = body ? String(Buffer.byteLength(body)) : '';
  const bodyHash = body ? md5hex(body.slice(0, 102400)) : '';
  return [method.toUpperCase(), accept || '', contentType || '', bodyLength, ts, bodyHash, canonicalUrl].join('\n');
}

function buildBuildTag(ts) {
  const stamp = `${Math.floor(ts / 1000)}${String(ts % 1000).padStart(3, '0')}000${String(randomInt(1000)).padStart(3, '0')}`;
  return `${stamp}.${md5hex(`${cfg.client_build_cert_sha256}${cfg.client_build_salt}${stamp}`)}`;
}

function buildSignedHeaders(method, url, body, token) {
  const ts = Date.now();
  const accept = 'application/json';
  const contentType = 'application/json';
  const signature =
    `${ts}|2|` +
    createHmac('md5', secret)
      .update(buildCanonical(method, accept, contentType, url, body, ts))
      .digest('base64');
  const reversedTs = String(ts).split('').reverse().join('');
  const buildTag = buildBuildTag(ts);
  const versionCode = cfg.version_codes[randomInt(cfg.version_codes.length)];
  const clientInfo = {
    package_name: cfg.package_name,
    version_name: cfg.version_name,
    version_code: versionCode,
    os: 'android',
    os_version: '13',
    install_ch: 'ps',
    device_id: randomHex(32),
    install_store: 'ps',
    gaid: '11111111-1111-1111-1111-111111111111',
    brand: 'Redmi',
    model: '23078RKD5C',
    system_language: 'en',
    net: 'NETWORK_WIFI',
    region: 'US',
    timezone: 'Asia/Kolkata',
    sp_code: '40401',
    'X-Play-Mode': '2',
    'X-Client-Build': buildTag,
  };
  const headers = {
    'user-agent': `${cfg.package_name}/${versionCode} (Linux; U; Android 13; en_US; 23078RKD5C; Build/TQ2A.230405.003; Cronet/${cfg.cronet_version})`,
    accept,
    'content-type': contentType,
    connection: 'keep-alive',
    'x-client-token': `${ts},${md5hex(reversedTs)}`,
    'x-tr-signature': signature,
    'x-client-build': buildTag,
    'x-client-info': JSON.stringify(clientInfo),
    'x-client-status': '0',
    'x-forwarded-for': `${cfg.mobile_hosts.length ? '103.241' : '103.241'}.${randomInt(250) + 1}.${randomInt(250) + 1}.${randomInt(250) + 1}`,
  };
  if (token) headers.authorization = `Bearer ${token}`;
  return headers;
}

async function request(url, options = {}) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(25000) });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON body */
  }
  return { status: response.status, json, text: text.slice(0, 300) };
}

async function main() {
  const report = { checked_at: new Date().toISOString(), config: CONFIG_PATH, steps: {} };
  const fail = (step, reason) => {
    report.steps[step] = { ok: false, error: reason };
    throw Object.assign(new Error(`${step}: ${reason}`), { step });
  };

  // 1. Signed mobile BFF: login, homepage tab, search.
  let login = null;
  let lastError = '';
  for (const base of cfg.mobile_hosts) {
    try {
      const url = `${base.replace(/\/$/, '')}/wefeed-mobile-bff/user-api/visitor-login`;
      const res = await request(url, { method: 'POST', headers: buildSignedHeaders('POST', url, '{}'), body: '{}' });
      if (res.status === 200 && res.json?.data?.token) {
        login = { base, token: res.json.data.token };
        break;
      }
      lastError = `${base} -> HTTP ${res.status} ${res.text}`;
    } catch (error) {
      lastError = `${base} -> ${error}`;
    }
  }
  if (!login) fail('login', `no mobile host accepted signed visitor-login: ${lastError}`);
  report.steps.login = { ok: true, host: login.base };

  let firstSubjectId = null;
  {
    const url = `${login.base}/wefeed-mobile-bff/tab-operating?page=1&tabId=1`;
    const res = await request(url, { headers: buildSignedHeaders('GET', url, null, login.token) });
    if (res.status !== 200) fail('homepage', `HTTP ${res.status} ${res.text}`);
    report.steps.homepage = { ok: true, status: res.status };
  }
  {
    const url = `${login.base}/wefeed-mobile-bff/subject-api/search/v2`;
    const body = JSON.stringify({ keyword: 'inception', page: 1, perPage: 15, subjectType: 0 });
    const res = await request(url, { method: 'POST', headers: buildSignedHeaders('POST', url, body, login.token), body });
    if (res.status !== 200) fail('search', `HTTP ${res.status} ${res.text}`);
    const results = res.json?.data?.results || res.json?.results || [];
    const first = results.flatMap((entry) => entry.subjects || [])[0];
    if (!first?.subjectId) fail('search', `no subjects in response: ${res.text}`);
    firstSubjectId = String(first.subjectId);
    report.steps.search = { ok: true, status: res.status, sample_subject: firstSubjectId };
  }

  // 2. H5 API: detail, dynamic player domain, direct MP4 play URL.
  const h5Base = cfg.h5_api_base.replace(/\/$/, '');
  const h5Headers = {
    'user-agent': cfg.h5_user_agent,
    referer: cfg.h5_referer,
    origin: cfg.h5_referer.replace(/\/$/, ''),
    accept: 'application/json',
    'x-client-info': JSON.stringify({ timezone: 'Asia/Dhaka' }),
    'x-request-lang': 'en',
  };
  const detailRes = await request(`${h5Base}/detail?subjectId=${firstSubjectId}`, { headers: h5Headers });
  const detailPath = detailRes.json?.data?.subject?.detailPath;
  if (detailRes.status !== 200 || !detailPath) {
    fail('h5_detail', `HTTP ${detailRes.status} ${detailRes.text}`);
  }
  report.steps.h5_detail = { ok: true, detailPath };

  const domainRes = await request(`${h5Base}/media-player/get-domain`, { headers: h5Headers });
  let playerDomain = cfg.h5_player_fallback_domain.replace(/\/$/, '');
  if (domainRes.status === 200 && typeof domainRes.json?.data === 'string' && domainRes.json.data.startsWith('http')) {
    playerDomain = domainRes.json.data.replace(/\/$/, '');
  }
  report.steps.h5_domain = { ok: true, domain: playerDomain, dynamic: domainRes.status === 200 };

  const playUrl = `${playerDomain}/wefeed-h5api-bff/subject/play?subjectId=${firstSubjectId}&se=0&ep=0&detailPath=${detailPath}`;
  const playRes = await request(playUrl, {
    headers: {
      'user-agent': cfg.h5_user_agent,
      accept: 'application/json',
      referer: `${playerDomain}/spa/videoPlayPage/movies/${detailPath}?id=${firstSubjectId}&type=/movie/detail&detailSe=0&detailEp=0&lang=en`,
      'x-client-info': JSON.stringify({ timezone: 'Asia/Dhaka' }),
    },
  });
  const streams = playRes.json?.data?.streams || [];
  const playable = streams.find((stream) => typeof stream.url === 'string' && stream.url.startsWith('http'));
  if (playRes.status !== 200 || !playable) {
    fail('h5_play', `HTTP ${playRes.status} ${playRes.text}`);
  }
  report.steps.h5_play = {
    ok: true,
    streams: streams.length,
    sample_url: playable.url.split('?')[0],
    resolution: playable.resolutions,
    signHeaderKey: playable.signHeaderKey || '',
  };

  report.ok = true;
  console.log(JSON.stringify(report, null, 2));
}

main().catch((error) => {
  const report = { ok: false, error: String(error.message || error), checked_at: new Date().toISOString() };
  console.error(JSON.stringify(report, null, 2));
  process.exit(1);
});
