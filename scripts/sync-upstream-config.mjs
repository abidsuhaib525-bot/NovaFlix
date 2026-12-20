#!/usr/bin/env node
/**
 * Keep config/upstream.json aligned with the current MovieBox-TUI source.
 *
 * The TUI repository tracks upstream signing changes (secret bytes, client
 * build certificate, version codes, host pool). This script extracts those
 * values and updates the local runtime config when they differ. It never
 * touches the H5 fields, which are maintained manually.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const CONFIG_PATH = resolve(process.env.UPSTREAM_CONFIG || 'config/upstream.json');
const REPO = process.env.UPSTREAM_TUI_REPO || 'mesamirh/MovieBox-TUI';
const CANDIDATE_BRANCHES = ['main', 'master'];

async function fetchText(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(25000) });
  if (!response.ok) throw new Error(`${url} -> HTTP ${response.status}`);
  return response.text();
}

async function fetchUpstreamFile(path) {
  let lastError;
  for (const branch of CANDIDATE_BRANCHES) {
    const url = `https://raw.githubusercontent.com/${REPO}/${branch}/${path}`;
    try {
      return { text: await fetchText(url), url };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

function matchOrThrow(regex, text, label) {
  const match = text.match(regex);
  if (!match) throw new Error(`could not extract ${label} from upstream source`);
  return match;
}

function parseSecretBytes(cryptoText) {
  const raw = matchOrThrow(/const DEFAULT_SECRET_BYTES: &\[u8\] = b"((?:\\x[0-9a-fA-F]{2})+)"\s*;/, cryptoText, 'DEFAULT_SECRET_BYTES')[1];
  return [...raw.matchAll(/\\x([0-9a-fA-F]{2})/g)].map((m) => m[1].toLowerCase()).join('');
}

function parseVersionCodes(cryptoText) {
  const raw = matchOrThrow(/let version_codes = \[([^\]]+)\]\s*;/, cryptoText, 'version_codes')[1];
  const codes = raw
    .split(',')
    .map((part) => Number(part.trim()))
    .filter((value) => Number.isInteger(value) && value > 0);
  if (codes.length === 0) throw new Error('version_codes list was empty in upstream source');
  return codes;
}

function parseHosts(clientText) {
  const block = matchOrThrow(/const HOST_POOL: &\[&str\] = &\[([\s\S]*?)\];/, clientText, 'HOST_POOL')[1];
  const hosts = [...block.matchAll(/"([^"]+)"/g)].map((m) => m[1].replace(/\/+$/, ''));
  if (hosts.length === 0) throw new Error('HOST_POOL was empty in upstream source');
  return [...new Set(hosts)];
}

function parsePackageInfo(cryptoText) {
  const packageName = matchOrThrow(/"package_name":"([^"]+)"/, cryptoText, 'package_name')[1];
  const versionName = matchOrThrow(/"version_name":"([^"]+)"/, cryptoText, 'version_name')[1];
  const cronetVersion = matchOrThrow(/Cronet\/([0-9.]+)/, cryptoText, 'Cronet version')[1];
  return { package_name: packageName, version_name: versionName, cronet_version: cronetVersion };
}

function stableEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

async function main() {
  const [{ text: cryptoText, url: cryptoUrl }, { text: clientText, url: clientUrl }] = await Promise.all([
    fetchUpstreamFile('src/providers/moviebox/crypto.rs'),
    fetchUpstreamFile('src/providers/moviebox/client.rs'),
  ]);

  const upstream = {
    mobile_hosts: parseHosts(clientText),
    mobile_secret_hex: parseSecretBytes(cryptoText),
    client_build_cert_sha256: matchOrThrow(/const STOCK_CERT_SHA256: &str = "([0-9a-fA-F]{64})"/, cryptoText, 'STOCK_CERT_SHA256')[1].toLowerCase(),
    client_build_salt: matchOrThrow(/const BUILD_TAG_SALT: &str = "([^"]+)"/, cryptoText, 'BUILD_TAG_SALT')[1],
    version_codes: parseVersionCodes(cryptoText),
    ...parsePackageInfo(cryptoText),
  };

  let config = {};
  if (existsSync(CONFIG_PATH)) {
    config = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
  }
  if (!config.moviebox) config.moviebox = {};
  config.schema ??= 1;
  config.source = `https://github.com/${REPO}`;

  const changed = [];
  for (const [key, value] of Object.entries(upstream)) {
    if (!stableEqual(config.moviebox[key], value)) {
      config.moviebox[key] = value;
      changed.push(key);
    }
  }

  if (changed.length === 0) {
    console.log('upstream config is already in sync with MovieBox-TUI');
    return;
  }

  config.updated_at = new Date().toISOString();
  mkdirSync(dirname(CONFIG_PATH), { recursive: true });
  writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + '\n');
  console.log(`updated ${CONFIG_PATH}: ${changed.join(', ')}`);
  console.log(`sources: ${cryptoUrl} , ${clientUrl}`);
}

main().catch((error) => {
  console.error(`upstream config sync failed: ${error.message || error}`);
  process.exit(1);
});
