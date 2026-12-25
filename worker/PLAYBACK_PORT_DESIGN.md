# Generic playback port: Cloudflare design and acceptance criteria

## Status

This is the implementation design and acceptance checklist. The Worker now has Durable Object-backed session creation and GET/HEAD proxy routes, composed path authorization/upstream-fetch/manifest-rewrite handling, a global eight-session registry, bounded DASH segment caching, cross-isolate fetch coordination, and parallel range assembly. Unit tests use mocked upstream responses and a dedicated local Node HTTP mock-upstream suite exercises the composed proxy against real streamed HTTP responses (redirects, oversized chunked manifests, upstream 5xx responses, media streaming, and interrupted connections). A separate Cloudflare `workerd` suite exercises real local SQLite-backed Durable Objects, cache persistence across forced eviction, concurrent session-cap enforcement, idle-alarm expiry, HLS rewriting through the Hono route, and redirect rejection through the Worker fetch path. This is not a claim of production readiness: the owner-approved hostname list is not configured, live-provider testing and deployment have not been performed, and DNS destination safety still requires owner review. Speculative prefetch remains disabled to match Rust's current zero-lookahead setting.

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
5. Keep the bounded, session-local DASH segment cache in Durable Object storage, with segment bodies and metadata in separate keys. Cache loss or eviction must affect performance, not authorization or correctness.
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
- Restrict request headers to the implemented allowlist: User-Agent, Referer, Origin, Accept, Accept-Language, X-Client-Token, and X-TR-Signature. Reject Authorization, Proxy-Authorization, CR/LF, invalid names, oversized values, hop-by-hop headers, cookies, browser-controlled forwarding headers, and unreviewed provider headers.
- Validate range syntax and length. Support only one byte range. Preserve valid 200/206/416 semantics and content-range headers.
- Bound playback session JSON bodies (256 KiB), manifest bodies (2 MiB in the current Worker, stricter than Rust's 4 MiB), subtitle bodies (2 MiB), and upstream timeouts. Ordinary media bodies are streamed rather than buffered. Avoid unbounded `arrayBuffer()` calls on unknown-size responses.
- Rewrite HLS and DASH references through the session proxy. Resolve relative and protocol-relative references against the current manifest URL, then validate each resulting host before emitting it.
- Keep response caching private/no-store. Never cache user-specific signed media URLs in shared caches.
- Return generic upstream errors. Do not return upstream response bodies, credentials, or signed URLs in error messages.

The current URL validator does not provide DNS-rebinding protection by itself. The fetch implementation must rely on Cloudflare's outbound network protections and the exact owner allowlist, reject redirects, and never provide an arbitrary fetch endpoint. If an owner-approved hostname can resolve to private infrastructure, remove it from the allowlist.

## Compatibility and implementation sequence

1. [x] Add the Durable Object class, binding, and SQLite-backed migration.
2. [x] Add schema validation and source/session creation, including Rust-compatible provider aliases and subtitle track objects.
3. [x] Add the proxy path decoder and per-session host checks; support GET and HEAD only.
4. [x] Compose bounded upstream fetches, safe response headers, byte ranges, and subtitle handling.
5. [x] Connect DASH and HLS rewriting with relative, absolute, protocol-relative, and query-bearing reference tests.
6. [x] Add ten-minute idle expiry and alarm behavior with missing, expired, and active-session tests.
7. [x] Add a Cloudflare `workerd` runtime suite for real Durable Object storage, 4 MiB cache writes, forced eviction/recovery, the global session cap, and idle alarms.
8. [x] Add a local Node HTTP mock-upstream service for redirect, chunked streaming-size-limit, upstream 5xx, successful media streaming, and interrupted-connection tests against the composed proxy handler. The mock service is isolated to Node unit tests; `workerd` tests continue to validate Worker runtime behavior separately.
9. [x] Replace the 501 playback route handlers with the Durable Object-backed implementation.

Do not add an unrestricted `?url=` proxy route. Do not enable a provider merely because the proxy can technically fetch its URL. Provider availability and source authorization remain separate gates.

## Exit criteria

Generic playback is not complete until all of the following are true:

- [x] The Rust request and response contract is represented in Worker tests, including provider aliases, subtitle-track objects, and a browser-facing response that omits provider auth headers.
- [x] Session and cache state survive forced Durable Object eviction in local `workerd`; the idle alarm expires a session whose activity timestamp has elapsed.
- [x] Source and subtitle host checks are enforced at creation and on every proxied reference.
- [x] Upstream redirects are rejected, so they cannot escape the allowlist.
- [x] No provider auth header crosses host boundaries; subtitle requests receive only User-Agent and Referer.
- [x] HLS and DASH fixtures demonstrate rewriting and relative URL resolution, including route-level mocked-upstream tests.
- [x] Range, HEAD, generic upstream error, bounded-size, rejected-fetch, and timeout-abort behavior are covered by helper and route tests. The timeout test injects an already-aborted signal to verify deterministic error handling without waiting 20 seconds; the local HTTP suite additionally covers real chunked responses and connection interruption.
- Tests run in CI and pass.
- [ ] The owner supplies and reviews the exact approved hostname list, including DNS destination safety, and configures the Durable Object binding/secret.
- [x] Add a global session cap equivalent to the Rust eight-session soft limit, using a singleton registry Durable Object.
- [x] Add bounded per-session DASH segment caching: 10 entries, 4 MiB per entry, 8 MiB per session; with the eight-session cap, the theoretical aggregate cache ceiling is 64 MiB.
- [x] Add transactional per-session Durable Object fetch claims so concurrent Worker isolates coordinate one in-flight segment request; followers poll for a cached result and retry the claim for up to 15 seconds.
- [x] Port Rust's 95 KiB parallel range assembly for DASH segments, with at most six concurrent requests and a 50-range request ceiling (about 4.64 MiB at 95 KiB per range); validate every returned Content-Range and exact chunk length.
- [x] Local `workerd` integration tests cover Durable Object eviction/recovery, SQLite-backed cache values, registry enforcement, and alarm expiry.
- [ ] Hosted Cloudflare environment testing and owner-approved upstream integration remain outstanding.
- [ ] Deployment and live-provider testing remain owner-controlled.

The playback routes are now implemented in the migration branch, but they must not be treated as production-ready until the outstanding owner-controlled and integration-testing criteria are complete.
