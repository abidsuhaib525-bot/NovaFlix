# Generic playback port: Cloudflare design and acceptance criteria

## Status

This is an implementation design, not a claim that generic playback works. The Worker currently returns HTTP 501 for session creation and manifest/segment proxy requests. The standalone URL validator in `src/playback-security.ts` is not wired into those routes.

## Rust contract to preserve

The Rust API exposes:

- `POST /api/playback/session`
- `GET /api/playback/{sid}/{*path}`
- `HEAD /api/playback/{sid}/{*path}`

The session request contains:

```json
{
  "provider": "moviebox",
  "url": "https://approved.example/path/manifest.mpd?signature=...",
  "headers": [["Referer", "https://approved.example/"]],
  "subtitle": null,
  "subtitles": [],
  "source_label": "Direct",
  "max_height": null
}
```

The response contains `session_id`, `manifest_url`, `proxy_base`, and `source`. The proxy URL must preserve the upstream path and query so relative DASH/HLS references resolve beneath the same session prefix.

The Rust session is pinned to the exact target host and explicitly registered subtitle hosts. It expires after ten idle minutes, is reaped, and the process limits the registry to eight sessions. Unknown or expired IDs return 404. Only GET and HEAD are supported by the proxy.

## Proposed Worker architecture

Use one Durable Object instance per opaque session ID:

1. Add a `PLAYBACK_SESSIONS` Durable Object namespace binding and migration in Wrangler.
2. Create the session only after validating the request body, source URL, provider enum, upstream hostname, subtitle URLs, header names/values, and numeric limits.
3. Generate a cryptographically random 128-bit session ID using Web Crypto. Route session requests to the Durable Object selected by that ID.
4. Store the immutable session configuration in Durable Object storage: provider, target URL, target hostname, approved subtitle URLs/hosts, bounded auth headers, source label, max height, and created/last-activity timestamps.
5. Keep caches in memory only. Losing a cache after eviction or restart must affect performance, not correctness.
6. Refresh last activity on successful session lookup and use a Durable Object alarm to expire idle sessions after ten minutes. Do not depend on Worker process memory or a global map.
7. Keep the opaque session ID as a bearer capability, matching the current Rust model. Never log it, upstream signed query strings, or auth-header values.

A Durable Object is not a reason to accept arbitrary URLs. It is only the per-session state and serialization boundary.

## URL and network security requirements

- Require HTTPS for generic playback sources. Do not silently permit HTTP.
- Use exact hostname matching against an owner-managed `PLAYBACK_ALLOWED_HOSTS` binding. No wildcard, suffix, substring, or implicit subdomain matching.
- Validate every subtitle URL against the same configured host set before adding its host to the session.
- Reject credentials in URLs, custom ports, IP literals, local hostnames, malformed URLs, and overlong values.
- Parse the URL once and use the parsed canonical hostname for policy checks. Do not validate one string and fetch a differently normalized string.
- Use `redirect: 'manual'` on every upstream fetch. Reject redirects by default. If redirect support is later required, resolve the Location header, validate the new URL against the session host set and global allowlist, and repeat for every hop with a small hard limit.
- Never forward provider auth headers to a different host. Only the target host receives the full approved header set; subtitle hosts receive a minimal safe header set.
- Restrict request headers to a reviewed allowlist. Reject CR/LF, invalid names, oversized values, hop-by-hop headers, cookies, and browser-controlled forwarding headers.
- Validate range syntax and length. Support only one byte range. Preserve valid 200/206/416 semantics and content-range headers.
- Bound manifest bodies (4 MiB maximum, matching the Rust implementation), subtitle bodies, segment buffers, and upstream timeouts. Avoid unbounded `arrayBuffer()` calls on unknown-size responses.
- Rewrite HLS and DASH references through the session proxy. Resolve relative and protocol-relative references against the current manifest URL, then validate each resulting host before emitting it.
- Keep response caching private/no-store. Never cache user-specific signed media URLs in shared caches.
- Return generic upstream errors. Do not return upstream response bodies, credentials, or signed URLs in error messages.

The current URL validator does not provide DNS-rebinding protection by itself. The fetch implementation must rely on Cloudflare's outbound network protections and the exact owner allowlist, reject redirects, and never provide an arbitrary fetch endpoint. If an owner-approved hostname can resolve to private infrastructure, remove it from the allowlist.

## Compatibility and implementation sequence

1. Add Durable Object class, binding, and migration without exposing a working route.
2. Add schema validation and source/session creation, with tests for all accepted/rejected request fields.
3. Add the proxy path decoder and session host checks; support GET and HEAD only.
4. Port bounded upstream fetches, response header filtering, byte ranges, and subtitle handling.
5. Port DASH rewriting, then HLS rewriting, with fixture-based tests for relative, absolute, protocol-relative, query-bearing, and cross-host references.
6. Add expiry/alarm behavior and tests for missing, expired, and active sessions.
7. Add integration tests with a local mock upstream that can return redirects, oversized manifests, invalid ranges, and cross-host manifest references.
8. Only then replace the 501 route handlers.

Do not add an unrestricted `?url=` proxy route. Do not enable a provider merely because the proxy can technically fetch its URL. Provider availability and source authorization remain separate gates.

## Exit criteria

Generic playback is not complete until all of the following are true:

- The Rust request and response contract is represented in Worker tests.
- Session state survives Durable Object instance eviction and expires correctly.
- Source and subtitle host checks are enforced at creation and on every proxied reference.
- Redirects cannot escape the allowlist.
- No provider auth header crosses host boundaries.
- HLS and DASH fixtures demonstrate correct rewriting and relative URL resolution.
- Range, HEAD, error, size-limit, and timeout behavior are tested.
- Tests run in CI and pass.
- The owner supplies the exact approved hostname list and configures the Durable Object binding.
- Deployment and live-provider testing remain owner-controlled.

Until then, the existing 501 responses are intentional and must remain.
