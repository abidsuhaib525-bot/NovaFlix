import { describe, expect, it, vi } from 'vitest';
import { isAccessEmailAllowed, verifyCloudflareAccessJwt } from '../src/access';

const issuer = 'https://example.cloudflareaccess.com';
const audience = 'novaflix-test-audience';
const encoder = new TextEncoder();
const encode = (value: Uint8Array) => {
  let binary = '';
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('=', '').replaceAll('+', '-').replaceAll('/', '_');
};
const encodeJson = (value: unknown) => encode(encoder.encode(JSON.stringify(value)));

async function signedToken(claims: Record<string, unknown>) {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  ) as CryptoKeyPair;
  const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const header = encodeJson({ alg: 'RS256', typ: 'JWT', kid: 'test-key' });
  const payload = encodeJson(claims);
  const signingInput = header + '.' + payload;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, encoder.encode(signingInput));
  const token = signingInput + '.' + encode(new Uint8Array(signature));
  const fetcher = vi.fn(async () => new Response(JSON.stringify({
    keys: [{ ...publicJwk, kid: 'test-key', alg: 'RS256', use: 'sig' }],
  }), { status: 200, headers: { 'content-type': 'application/json' } }));
  return { token, fetcher };
}

describe('Cloudflare Access JWT verification', () => {
  it('matches owner emails case-insensitively and rejects missing or unlisted identities', () => {
    expect(isAccessEmailAllowed('Owner@Example.com', ['owner@example.com'])).toBe(true);
    expect(isAccessEmailAllowed('other@example.com', ['owner@example.com'])).toBe(false);
    expect(isAccessEmailAllowed(undefined, ['owner@example.com'])).toBe(false);
    expect(isAccessEmailAllowed('owner@example.com', [])).toBe(false);
  });

  it('accepts a correctly signed token with the expected issuer and audience', async () => {
    const now = Math.floor(Date.now() / 1000);
    const { token, fetcher } = await signedToken({
      iss: issuer, aud: [audience], exp: now + 300, nbf: now - 5, email: 'owner@example.com',
    });
    const claims = await verifyCloudflareAccessJwt(token, issuer, audience, fetcher);
    expect(claims.email).toBe('owner@example.com');
    expect(fetcher).toHaveBeenCalledWith(issuer + '/cdn-cgi/access/certs', expect.anything());
  });

  it('rejects a token with the wrong issuer or audience', async () => {
    const now = Math.floor(Date.now() / 1000);
    const { token, fetcher } = await signedToken({ iss: issuer, aud: 'wrong', exp: now + 300 });
    await expect(verifyCloudflareAccessJwt(token, issuer, audience, fetcher)).rejects.toThrow();
  });

  it('rejects expired tokens', async () => {
    const now = Math.floor(Date.now() / 1000);
    const { token, fetcher } = await signedToken({ iss: issuer, aud: audience, exp: now - 1 });
    await expect(verifyCloudflareAccessJwt(token, issuer, audience, fetcher)).rejects.toThrow('Access token expired');
  });

  it('rejects invalid signatures', async () => {
    const now = Math.floor(Date.now() / 1000);
    const { token, fetcher } = await signedToken({ iss: issuer, aud: audience, exp: now + 300 });
    const parts = token.split('.');
    const tampered = parts[0] + '.' + encodeJson({ iss: issuer, aud: 'changed-audience', exp: now + 300 }) + '.' + parts[2];
    await expect(verifyCloudflareAccessJwt(tampered, issuer, audience, fetcher)).rejects.toThrow();
  });

  it('rejects an insecure issuer before fetching signing keys', async () => {
    const fetcher = vi.fn();
    await expect(verifyCloudflareAccessJwt('a.b.c', 'http://example.cloudflareaccess.com', audience, fetcher)).rejects.toThrow('trusted HTTPS URL');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('rejects malformed tokens before fetching signing keys', async () => {
    const fetcher = vi.fn();
    await expect(verifyCloudflareAccessJwt('not-a-jwt', issuer, audience, fetcher)).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
});
