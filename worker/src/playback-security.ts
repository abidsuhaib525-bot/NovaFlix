const LOCAL_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa', '.test', '.invalid'];

function isPrivateIpv4(hostname: string): boolean {
  const parts = hostname.split('.');
  if (parts.length !== 4 || parts.some((part) => !/^\\d{1,3}$/.test(part))) return false;
  const octets = parts.map(Number);
  if (octets.some((part) => part < 0 || part > 255)) return false;
  const a = octets[0] ?? -1;
  const b = octets[1] ?? -1;
  return a === 0 || a === 10 || a === 127 ||
    (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) ||
    a >= 224;
}

function isIpLiteral(hostname: string): boolean {
  return hostname.includes(':') || /^\\d{1,3}(?:\\.\\d{1,3}){3}$/.test(hostname);
}

/**
 * Validate an upstream playback source against an exact, owner-configured
 * hostname allowlist. This is only the URL-level gate: fetches must still
 * disable redirects and revalidate every redirect target before following it.
 */
export function validatePlaybackSource(value: unknown, configuredHosts: string): string | null {
  if (typeof value !== 'string' || value.length > 4096) return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  const hostname = url.hostname.toLowerCase().replace(/\\.$/, '');
  if (!hostname || isIpLiteral(hostname) || isPrivateIpv4(hostname) ||
      LOCAL_SUFFIXES.some((suffix) => hostname === suffix.slice(1) || hostname.endsWith(suffix))) return null;
  const allowed = new Set(configuredHosts.split(',').map((host) => host.trim().toLowerCase().replace(/\\.$/, '')).filter(Boolean));
  if (!allowed.has(hostname)) return null;
  return url.toString();
}

export function isPlaybackHostAllowed(value: string, configuredHosts: string): boolean {
  return validatePlaybackSource(value, configuredHosts) !== null;
}
