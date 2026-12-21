export function isAccessEmailAllowed(email: unknown, allowedEmails: string[]): boolean {
  return typeof email === 'string' && allowedEmails.includes(email.trim().toLowerCase());
}

export interface AccessClaims {
  iss: string;
  aud: string | string[];
  exp: number;
  nbf?: number;
  email?: string;
}

interface AccessJwk extends JsonWebKey { kid?: string; alg?: string; }
interface JwksResponse { keys?: AccessJwk[]; }

function decodeBase64Url(value: string): Uint8Array {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function decodeJsonPart(value: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(new TextDecoder().decode(decodeBase64Url(value)));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid JWT object');
  return parsed as Record<string, unknown>;
}

export async function verifyCloudflareAccessJwt(
  token: string,
  issuer: string,
  audience: string,
  fetcher: typeof fetch = fetch,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<AccessClaims> {
  const parts = token.split('.');
  if (parts.length !== 3 || !issuer || !audience) throw new Error('Invalid Access token');
  const issuerUrl = new URL(issuer);
  if (issuerUrl.protocol !== 'https:' || issuerUrl.username || issuerUrl.password) throw new Error('Cloudflare Access issuer must be a trusted HTTPS URL');
  const header = decodeJsonPart(parts[0]!);
  const payload = decodeJsonPart(parts[1]!);
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw new Error('Unsupported JWT algorithm');

  const jwksUrl = new URL('/cdn-cgi/access/certs', issuerUrl);
  const jwksResponse = await fetcher(jwksUrl.toString(), { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(5000) });
  if (!jwksResponse.ok) throw new Error('Unable to retrieve Access signing keys');
  const jwks = await jwksResponse.json() as JwksResponse;
  const jwk = jwks.keys?.find((key) => key.kid === header.kid && key.kty === 'RSA' && key.alg === 'RS256');
  if (!jwk) throw new Error('Unknown Access signing key');

  const key = await crypto.subtle.importKey(
    'jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'],
  );
  const validSignature = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    key,
    decodeBase64Url(parts[2]!).buffer as ArrayBuffer,
    new TextEncoder().encode(parts[0] + '.' + parts[1]).buffer as ArrayBuffer,
  );
  if (!validSignature) throw new Error('Invalid Access signature');

  const tokenAudiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (payload.iss !== issuer || !tokenAudiences.includes(audience)) throw new Error('Access issuer or audience mismatch');
  if (typeof payload.exp !== 'number' || payload.exp <= nowSeconds) throw new Error('Access token expired');
  if (payload.nbf !== undefined && (typeof payload.nbf !== 'number' || payload.nbf > nowSeconds)) {
    throw new Error('Access token is not active');
  }
  if (payload.iat !== undefined && (typeof payload.iat !== 'number' || payload.iat > nowSeconds + 60)) {
    throw new Error('Invalid Access token issue time');
  }
  return payload as unknown as AccessClaims;
}
