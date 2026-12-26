# NovaFlix Hono / Cloudflare Workers migration

## Current status

This directory is a parallel Worker implementation. The original Rust/Axum
backend and Docker deployment files are intentionally retained on this branch
until feature parity and deployment checks are complete.

The Worker currently provides:

- Hono + TypeScript entrypoint using the Cloudflare Workers runtime.
- API CORS and JSON error responses matching the existing
  `{ "error": string, "kind": string }` contract.
- Health endpoint with binding diagnostics (public for uptime checks).
- Verified Cloudflare Access JWT middleware on all other `/api/*` routes. It validates RS256 signatures against the Access JWKS endpoint, then checks issuer, audience, expiration, not-before, and issue-time claims. It also checks the verified JWT email against `CF_ACCESS_ALLOWED_EMAILS`. Missing configuration fails closed with HTTP 503; missing or invalid assertions return HTTP 401, and non-allowlisted identities return HTTP 403.
- SPA asset fallback through the Workers static-assets binding.
- D1-backed history, favourites, and settings endpoints, with KV retained only as a temporary compatibility fallback.
- Request validation for history/favourite identities, episode numbers, favourite media types, timestamps, and settings fields; malformed JSON is reported as HTTP 400.
- Dramachi search through its JSON API, with pagination validation, normalized catalog items, and upstream error handling.
- Static homepage tab and browse-preset contracts matching the Rust API; the adult-only tab is intentionally excluded.
- Empty search-suggestion queries return an empty list, matching the Rust API; non-empty provider-backed suggestions remain explicitly unimplemented.
- Provider capability reporting now marks only implemented provider functionality as available; attempts to enable an unavailable provider adapter are rejected rather than persisting a misleading enabled state.
- Explicit route registration for the existing API surface. Unported features
  return HTTP 501 rather than fabricated empty data or fake success responses.
- Private media-service download proxy with a 256 KiB JSON control-body cap,
  configured shared-secret authentication, request IDs, strict request-header
  forwarding, redirect rejection, safe response-header filtering, single-range
  validation, and unbuffered file/SSE streaming. The media service itself must
  still be deployed and configured before these routes become available.

Provider-specific signing, network reachability, and resolver constraints are documented in [`docs/provider-porting-boundaries.md`](docs/provider-porting-boundaries.md). Rust dependency audit findings and the safe remediation sequence are tracked in [`docs/dependency-audit-follow-up.md`](../docs/dependency-audit-follow-up.md). This is the implementation boundary for MovieBox, 4KHDHub mirror resolution, and BDIX; it does not mark those providers as available.

## Runtime architecture

```text
Browser / React SPA
       |
       v
Cloudflare Worker (Hono + TypeScript)
  |       |          |
  |       |          +-- D1 (transactional library/settings persistence)
  |       |
  |       +------------- external media worker (future, trusted service)
  |
  +--------------------- provider adapters (to be ported)
  |
  +--------------------- PlaybackSessionDurableObject (per-session state)
```

Cloudflare Workers cannot launch native `ffmpeg` or `yt-dlp` processes. Those
features must not be emulated inside the Worker.

### Media-processing replacement

Use a separately deployed media-processing service for adaptive downloads and
container remuxing. The Worker should authenticate to that service using a
secret binding and send a narrowly scoped job payload. The media service should:

1. Validate source URLs and allow only approved provider/CDN hosts.
2. Fetch manifests and media using bounded timeouts and size limits.
3. Run FFmpeg / yt-dlp in its own isolated runtime (container or managed job).
4. Store output in object storage (R2 is a possible destination).
5. Report job state and progress to the Worker through an authenticated API.
6. Never accept arbitrary shell arguments or arbitrary user-supplied URLs.

The browser playback proxy is a separate concern from server-side downloads.
A Worker can proxy HTTP requests, but the current Rust proxy's session model,
host allowlist, manifest rewriting, range semantics, subtitle handling, and
cache behavior must be ported and tested before replacing it.

## Required environment bindings

Configure these in the Cloudflare Worker settings or Wrangler environment:

- `NOVAFLIX_DB`: D1 database binding. Apply `worker/migrations/0001_initial.sql` using Wrangler migrations.
- `NOVAFLIX_KV`: optional temporary compatibility fallback; do not rely on it for concurrent production writes.
- `TV_ALLOWED_HOSTS`: comma-separated exact hostnames approved by the owner for TV playlist-file fetches. No wildcard or suffix matching is used; redirects are rejected.
- `TV_STREAM_ALLOWED_HOSTS`: comma-separated exact hostnames approved by the owner for channel URLs returned from those playlists. Channels outside this allowlist are discarded.
- `TV_SESSION_SECRET`: a 32+ character Worker secret used to sign 30-minute channel-scoped playback tokens. The proxy rejects requests without a valid token and confines HLS references to the channel's directory path.
- `PLAYBACK_SESSIONS`: per-session Durable Object namespace binding; Wrangler migration `v1` provisions the SQLite-backed `PlaybackSessionDurableObject` class.
- `PLAYBACK_SESSION_REGISTRY`: singleton Durable Object namespace binding; Wrangler migration `v2` provisions `PlaybackSessionRegistryDurableObject`, which serializes session registration/touch operations and enforces the Rust eight-session soft cap.
- `PLAYBACK_ALLOWED_HOSTS`: comma-separated exact HTTPS hostnames approved by the owner for generic playback. Leave unset until the owner has confirmed source authorization; session creation fails closed without it. Do not use wildcards.
- `DRAMACHI_AUTHORIZED`: set to literal `true` only after confirming the source is authorized; otherwise Dramachi search/details stay disabled.
- `DRAMACHI_API_URL`: optional HTTPS API origin for the Dramachi adapter.
- `FOURKHDHUB_BASE_URL`: optional HTTPS base URL for the 4KHDHub search adapter; defaults to the existing Rust provider's configured public site.
- `MEDIA_WORKER_URL`: HTTPS origin of the separately hosted media service.
- `MEDIA_WORKER_TOKEN`: secret used to authenticate to that service.
- `CF_ACCESS_ISSUER` and `CF_ACCESS_AUD`: Cloudflare Access issuer and application audience.
- `CF_ACCESS_ALLOWED_EMAILS`: comma-separated owner email allowlist. Protected API requests fail closed if it is missing.

Adapter availability is not a licensing determination. The existing Dramachi search/details adapter has not been independently verified as an authorized catalogue source; it is disabled by default and requires the owner to set `DRAMACHI_AUTHORIZED=true` after confirming the rights and applicable terms. No Dramachi stream resolver or download integration is enabled. The Worker reports only adapters actually available in this migration as enabled. Legacy settings that mark unported adapters (MovieBox, 4KHDHub, BDIX, or addons) as enabled are normalized to disabled, and an unavailable active provider falls back to Dramachi only when its explicit authorization flag is enabled; otherwise the provider remains unavailable. Settings updates and provider-toggle requests reject attempts to enable adapters that are not migrated.

D1 is the preferred backend. History upserts use a composite identity and favourite toggles use one atomic SQL upsert, avoiding the lost-update behaviour of KV read/modify/write. History identity includes canonical provider, subject ID, and media type; provider aliases are normalized on write, and D1 deletion also recognizes legacy alias spellings. The KV fallback remains for compatibility and is not suitable for concurrent production writes. The original Rust application has no account system and uses local single-user storage. The Worker must not imply multi-user support. Before public exposure, first put a verified Cloudflare Access identity gate in front of the single-owner app. Multi-user accounts require a separately designed identity model, a user_id column/key on every persisted record, ownership-scoped queries, and a data migration; do not treat an email header or an unverified Access header as authentication.

## Feature-port checklist

- [x] Add D1 schema and transactional history/favourite persistence primitives.
- [x] Implement history progress and mark-watched endpoints on the Worker.
- [x] Port the Dramachi search request and map its results to the shared catalog contract; keep it disabled until `DRAMACHI_AUTHORIZED=true` is explicitly configured.
- [x] Port Dramachi title metadata, language variants, and season episode listings; enforce the same explicit authorization gate.
- [ ] Port live provider clients: MovieBox signed upstream requests, visitor-session
      lifecycle, H5 fallback, and route wiring; 4KHDHub live mirror resolution; and
      BDIX CircleFTP/DhakaFlix network-side service integration.
- [x] Add pure, bounded 4KHDHub resolver parsing for the GreenMotors nested
      Base64/ROT13 payload, HubCloud candidate links, Watch Online URL unwrapping,
      PixelDrain API normalization, and playback/download candidate ranking.
      This does not perform network resolution: HubDrive/GreenMotors exact host
      allowlists, redirect-hop validation, and resolver route wiring remain
      incomplete, so 4KHDHub is still unavailable as a live resolver.
- [x] Add and test MovieBox JSON response adapters for search, metadata, seasons,
      episodes, audio variants, resource releases, and subtitles. This is parser-only;
      MovieBox remains unavailable until its signed client/session flow is ported.
- [x] Port the 4KHDHub details and release adapters, including series episode
      grouping, metadata extraction, filename quality/codec/language/size parsing,
      and bounded same-origin page fetches. External mirror links are constrained
      to HTTPS public-looking hosts; resolver-specific expansion remains separate.
- [x] Port the 4KHDHub search catalogue adapter using the existing Rust card
      contract, strict same-origin result URLs, HTTPS-only poster URLs, bounded
      HTML responses, redirect rejection, and request timeouts. Pagination is
      intentionally not advertised until the upstream page contract is ported.
- [x] Port Stremio addon installation, listing, enable/disable, removal, bounded
      catalog proxy, metadata details, stream discovery, and search aggregation.
- [ ] Port remaining provider catalog aggregation, suggestions, homepage catalog
      rails, non-addon details, resolutions, and subtitle selection.
      The Rust homepage implementation currently obtains catalogue items and
      ranking metrics from the MovieBox homepage response. Browse rails are
      derived by pooling tabs and sorting the returned `trending`, `rating`,
      `recent_rating`, and `popularity` metrics; they are not independent
      upstream feeds. Do not port this source unless its use is confirmed as
      authorized. A replacement source must provide an approved catalogue API
      and real ranking fields (or the rails must be redesigned without claiming
      unsupported rankings).
- [x] Port static homepage tab metadata and browse preset definitions.
- [x] Port playback session creation and secure proxying of HLS/DASH manifests,
      segments, byte ranges, and subtitles. Preserve the existing host/session
      restrictions and rewrite relative manifest URLs correctly.
- [x] Export `PlaybackSessionDurableObject`, declare the `PLAYBACK_SESSIONS`
      namespace binding, and add the SQLite-backed Wrangler migration. The
      public Hono routes now create, read, and proxy Durable Object sessions.
- [x] Add `PLAYBACK_SESSION_REGISTRY` and its SQLite-backed migration to enforce
      the eight-session cap across Worker isolates.
- [x] Implement and test the bounded, allowlisted poster proxy at `/api/poster?url=...` for the current Dramachi CDN. It validates the exact approved host, rejects redirects, enforces a timeout and image MIME allowlist, and caps response size. The legacy `/api/poster/:provider/:id` route remains HTTP 501 and is not the frontend proxy contract.
- [x] Validate settings payloads and normalize stale enable flags for provider adapters not yet migrated; reject attempts to activate unavailable providers.
- [ ] Expand the poster host allowlist only when another provider's image CDN is verified.
- [x] Port TV playlist configuration CRUD with HTTPS validation and D1/KV persistence.
- [x] Add typed frontend API client methods and response contracts for TV playlists, channels, and refresh summaries.
- [x] Add a Settings-page TV playlist manager with add/remove controls and authorization guidance.
- [x] Add a TV enable toggle that prevents playlist fetches when disabled.
- [x] Add an approved-channel preview in Settings without exposing playback controls before proxy migration.
- [x] Port TV playlist parsing, channel normalization, and refresh using exact host allowlists, manual redirect rejection, timeouts, and a 15 MiB response cap.
- [x] Port TV stream forwarding with exact host allowlisting, GET/HEAD restrictions, single byte-range support, manual redirect rejection, bounded HLS manifests, and allowlist-checked relative/absolute reference rewriting.
- [x] Connect approved TV HLS channels to a dedicated frontend player page; live playback is not written as completed movie history. DASH remains unsupported.
- [x] Wire every Worker download route through the private media-service proxy;
      keep missing/unsafe service configuration fail-closed and stream file/SSE
      responses without buffering.
- [ ] Deploy the external media-job service with durable task state, resumable
      storage, and R2-backed result delivery; the Worker proxy is only the gateway.
- [ ] Implement pause/resume/cancel semantics in the media-job service.
- [x] Add Worker route tests for D1 history upserts/favourite toggles and invalid library payloads.
- [ ] Expand cross-runtime contract tests across the Rust API and frontend
      types. Shared fixtures now cover empty search suggestions and playback
      session request/response shapes, with Rust and Worker tests consuming the
      playback fixture; broader endpoint coverage and direct frontend type
      assertions remain.
- [x] Run Worker TypeScript checks and tests plus frontend typecheck/build/tests in GitHub Actions CI. The Rust CI workflow is also enabled on this migration branch so the shared Rust/Worker playback fixture is compiled and tested here.
- [x] Add a separate Cloudflare `workerd` runtime suite that exercises real
      SQLite-backed Durable Objects, 4 MiB segment-cache persistence across
      eviction, the eight-session cap, and idle-alarm expiry.
- [ ] Run the Worker locally and validate browser behavior against owner-approved real source responses, including playback and downloads once those services exist.
- [x] Add a verified Cloudflare Access JWT gate for the single-owner Worker; fail closed when issuer/audience/owner allowlist configuration is missing.
- [ ] Configure a Cloudflare Access application and owner-only allow policy, then supply its issuer and audience in Worker secrets/vars before exposure. The Worker verifies the JWT; the Access policy must still restrict who Cloudflare admits.
- [x] Preserve the original single-owner model behind Cloudflare Access for this migration. Multi-user tenancy is explicitly out of scope; if it is ever added, design account lifecycle and user_id ownership across every D1/KV read/write first.
- [ ] Configure production bindings, secrets, custom domain, and deployment. This requires the owner's Cloudflare account and database/service resources; no credentials should be committed.
- [ ] Keep Docker/Rust deployment available as rollback until parity is signed off.

## Local commands

From this directory:

```sh
npm install
npm run typecheck
npm test
npm run dev
```

Build the frontend before testing the combined Worker asset route:

```sh
cd ../web
npm ci
npm run build
cd ../worker
npm run dev
```

Do not delete the Rust backend or merge this branch until the checklist is
completed and the replacement has passed real integration testing.


### Playback session security requirements

The Worker playback routes must remain gated from production use until the following requirements are implemented and reviewed. Do not turn the endpoint into a general-purpose URL proxy.

- Accept playback URLs only from an explicitly configured allowlist of approved provider/CDN hostnames, or from a separately verified owner-controlled source. A valid `http(s)` URL alone is not authorization.
- Reject loopback, private, link-local, reserved, and internal network destinations. Resolve and validate destination addresses where the runtime permits it, and re-check every redirect; preferably disable redirects unless each hop can be validated.
- Pin each session to its initial media host and explicitly registered subtitle hosts. Do not let a request path, query string, or subtitle URL widen the host allowlist.
- Store sessions in a Cloudflare Durable Object (or another shared, strongly consistent session service), not module-global memory. Worker isolates are ephemeral and do not share in-memory maps. Session records need an unguessable identifier, bounded lifetime, bounded concurrent sessions, and cleanup.
- Validate forwarded request headers against the implemented allowlist: User-Agent, Referer, Origin, Accept, Accept-Language, X-Client-Token, and X-TR-Signature. Authorization, cookies, forwarding headers, and unreviewed provider headers are rejected. Keep provider credentials server-side and forward them only to the pinned media host.
- Support only required methods (GET/HEAD), enforce request/response size and timeout limits, preserve byte-range semantics, and avoid unbounded manifest or segment caching.
- Parse and rewrite HLS/DASH references without allowing absolute or relative references to escape the session's approved host set. Subtitle hosts must be registered at session creation and checked independently.
- Playback source authorization is a product/security gate: only owner-owned, licensed, or otherwise explicitly authorized media sources may be configured. Do not add source resolvers for unauthorized catalogues or streams.
- Add tests for private-IP targets, host lookalikes, redirect escapes, header leakage, session isolation/expiry, unregistered subtitles, malformed manifests, and byte ranges before enabling the routes.

The Worker now enforces the URL-level source validator during Durable Object session creation. It requires HTTPS, exact owner-configured hostnames, and rejects credentials, custom ports, IP literals, private IPv4 ranges, local hostnames, and unapproved lookalike domains. The composed proxy handler resolves every requested media/subtitle path against the stored session host set before fetching. Upstream redirects are rejected, provider headers are not forwarded to subtitle hosts, and responses are private/no-store. This URL-level policy does not itself provide DNS-rebinding protection; owner-approved hostnames must be reviewed for their DNS destinations and must not resolve to private infrastructure.

Generic playback session creation and GET/HEAD proxy routes are now connected to the Durable Object and composed proxy handler. The session request body is capped at 256 KiB; subtitle and manifest bodies are capped at 2 MiB. Provider credentials remain in Durable Object storage and are omitted from the browser-facing `source.headers` array. The routes are covered at several levels: deterministic fetch-mock unit tests, a local Node HTTP mock-upstream suite that exercises real chunked streaming, redirects, 5xx responses, interrupted connections, and the composed Hono route, plus a separate `@cloudflare/vitest-plugin` suite. The latter exercises the actual local `workerd` runtime and SQLite-backed Durable Objects, including a 4 MiB cache entry across forced eviction, concurrent eight-session-cap enforcement, idle-alarm expiry, HLS manifest rewriting through the Hono route, and redirect rejection through the Worker fetch path. Timeout-abort handling is tested with a deterministic pre-aborted signal. These tests do not simulate a live Cloudflare edge or owner-approved upstream provider. Keep production source allowlists empty until the owner confirms authorization and reviews DNS/network exposure.


### TV playlist configuration status

The Worker now supports owner-authenticated playlist configuration CRUD:

- `GET /api/tv/playlists` lists configured HTTPS playlist URLs.
- `POST /api/tv/playlists` adds a URL, rejects duplicates, embedded credentials, non-HTTPS schemes, local hostnames, IP-literal hosts, and more than 50 entries.
- `DELETE /api/tv/playlists/:index` removes a configured entry.
- Playlist settings use the D1 `app_settings` document (`setting_key = 'tv'`) or the temporary KV compatibility key `tv:v1`.

These endpoints store configuration. Channel parsing and refresh now fetch only HTTPS playlist files whose exact hostnames appear in `TV_ALLOWED_HOSTS`; redirects are rejected, requests time out, and response bodies are capped at 15 MiB. Returned channel URLs must independently use HTTPS and match an exact hostname in `TV_STREAM_ALLOWED_HOSTS`; malformed or unapproved stream URLs are discarded, duplicate channel stream URLs are removed, and explicitly adult- or gambling-labelled channel names/groups are filtered. These label filters are not a content-rating guarantee, so playlist owners must still vet sources and exclude restricted material. Owners must add only sources they own or are licensed to use. The Worker now proxies only channel URLs on exact `TV_STREAM_ALLOWED_HOSTS` entries. It supports GET/HEAD, single byte ranges for media segments, no redirects, a 2 MiB HLS manifest cap, no-store responses, and rejects manifests that reference hosts outside the allowlist. DASH manifests return HTTP 501 until a safe DASH reference rewriter is implemented. No default public playlist catalogue is seeded by the Worker.


### Durable playback session implementation

The Durable Object class in `src/playback-session.ts` provides persistent session records, exact allowlist validation for media and subtitle URLs, bounded header input, ten-minute idle expiry, alarm-based cleanup, and explicit deletion. It now accepts the Rust API's subtitle-track objects (`url`, `lang`, and `label`) and stores their validated URLs separately for host authorization. Unit tests cover creation, subtitle metadata, rejected hosts/headers, missing configuration, missing/expired sessions, and deletion.

The per-session class is exported from the Worker entrypoint, declared as `PLAYBACK_SESSIONS`, and provisioned by Wrangler migration `v1`. A separate singleton registry class is bound as `PLAYBACK_SESSION_REGISTRY` and provisioned by migration `v2`. Session registration, activity updates, and expiry pruning use Durable Object storage transactions, so concurrent registry updates cannot overwrite one another. The registry enforces the Rust eight-session soft cap and deletes the least-recently-active session when a ninth session is registered. Tests cover LRU eviction, activity touches, and unknown sessions. The owner must still provide `PLAYBACK_ALLOWED_HOSTS` after confirming source authorization.

The path-resolution helper in `src/playback-path.ts` is now used by the composed proxy handler. It reconstructs the Rust proxy's `/https/host/path` and encoded `/sub/<url>` shapes, preserves query strings, and checks the resolved HTTPS hostname against the session's media and registered subtitle hosts. Its tests cover malformed encodings, lookalike hosts, credentials, ports, and unsupported schemes.

The upstream fetch policy is implemented in `src/playback-upstream.ts`. It forwards provider headers only to the pinned media host, limits subtitle-host forwarding to User-Agent and Referer, validates single byte ranges, uses manual redirect handling, applies a 20-second request timeout, and exposes only a small response-header allowlist. Redirects are rejected rather than followed. This helper is called by the public playback handler. The handler streams ordinary media responses, buffers subtitles and manifests under a 2 MiB limit, forces subtitle MIME types based on their extensions, and preserves the safe response headers needed for range playback. It rejects redirects. Large `.m4s` GETs use 95 KiB range chunks, at most six concurrent requests, and a 50-range request ceiling (about 4.64 MiB at 95 KiB per range); each Content-Range and body length is checked before assembly. Explicit browser Range requests remain single-range pass-throughs. Speculative prefetching remains disabled, matching the Rust implementation's current zero-lookahead setting.

### Manifest rewriting groundwork

Added `src/playback-rewrite.ts` with tested DASH and HLS rewrite helpers. DASH handling rewrites all absolute HTTP(S) URLs through the session proxy so the path resolver can authorize the pinned media host and registered subtitle hosts, preserves relative templates, expands the bare codec brands used by MovieBox, applies an optional representation-height cap, and can expose the first registered subtitle through the session proxy. HLS handling resolves relative variant/segment references against the playlist URL and rewrites URI attributes such as encryption keys and initialization maps. Both helpers reject oversized manifests/playlists.

The manifest rewrite helpers are now called by the public proxy handler. All rewritten references are checked by the path resolver against the current session before any upstream fetch; unregistered external hosts are denied rather than fetched directly, and custom ports remain deliberately rejected. The 2 MiB body limit is stricter than the Rust implementation's 4 MiB manifest limit. A bounded Durable Object-backed DASH segment cache is now connected to the proxy. Each session retains at most 10 entries, 4 MiB per entry, and 8 MiB total; combined with the eight-session registry cap, the theoretical segment-cache ceiling is 64 MiB. Cache entries are private to their session, pinned to the media host, limited to `.m4s` URLs, and evicted least-recently-used. Metadata and segment bodies use separate Durable Object storage keys so no individual value approaches SQLite-backed Durable Objects' 8 MiB combined key/value limit. Requests without a trustworthy bounded Content-Length are streamed without caching. The Worker reassembles uncached or cache-missed `.m4s` GETs using 95 KiB byte ranges, at most six concurrent range requests, and a 50-range request ceiling (about 4.64 MiB at 95 KiB per range). Each returned Content-Range and body length is validated before assembly. Explicit browser Range requests continue to pass through as single validated upstream ranges. A transactional per-session Durable Object claim coordinates concurrent fetches from separate Worker isolates; followers poll the cache and retry the claim for up to 15 seconds before using the upstream fallback.


## Addon management

The Worker supports listing, installing, toggling, and removing Stremio addons using the configured D1 settings store or KV compatibility store. Manifest requests require a public HTTPS URL, reject local/IP-literal hosts and non-standard ports, do not follow redirects, have a 10-second timeout, and are limited to 256 KiB. Installed addon records are capped at 50 and the manifest fields retained by the API match the existing Rust `InstalledAddon` response shape.

The metadata details endpoint also proxies only to an installed, enabled addon that declares metadata support and matches the requested media type and ID prefix. It accepts the frontend's `movie:<id>` and `series:<id>` identifiers, refuses redirects, applies a 10-second timeout and 1 MiB response limit, maps Stremio's optional `meta` wrapper into the frontend `MediaDetails` contract, caps episode/season output, and only returns HTTPS poster URLs. The search endpoint now queries enabled catalogue/metadata addons for both movies and series, maps results to the frontend catalogue contract, filters mismatched media types, limits each upstream response, and returns the first addon with usable results. Addon search is advertised as a supported provider capability; pagination remains unsupported. The streams endpoint now aggregates stream-capable installed addons for `movie:<id>` and `series:<id>` identifiers, adding the requested season/episode to series stream IDs. Each upstream call has a 5-second timeout, refuses redirects, and is capped at 1 MiB/100 stream entries. The Worker skips non-web-ready streams and only returns HTTPS URLs with public-looking hostnames; it filters forwarded headers to a small allowlist, deduplicates URLs, and sorts by detected quality and size. This is discovery only: it does not fetch media bytes or replace the separate media worker/playback proxy. The catalog endpoint now proxies requests only when the global `addons_enabled` setting is on and the requested addon is installed, enabled, and declares catalog support. It validates the requested media type and catalog ID, enforces the addon's declared types, refuses redirects, applies a 10-second timeout and 1 MiB response limit, accepts the common Stremio `metas`, `items`, and `results` payload shapes, maps results to the frontend `CatalogItem` contract, filters malformed IDs and media-type mismatches, and caps results at 100 items per response. The proxy deliberately does not expose arbitrary manifest URLs as a general-purpose fetch endpoint. The URL checks are syntactic only: they do not resolve and pin DNS answers, so they are not a complete DNS-rebinding defense. Keep addon installation owner-only behind the verified Access gate and do not describe arbitrary-host fetching as SSRF-proof. Before any broader exposure, add controlled outbound egress or a reliable destination-resolution/pinning policy and test it against rebinding and private-address answers.

## Download execution boundary

Cloudflare Workers do not provide the durable local filesystem and long-running range-transfer environment required by NovaFlix's existing download manager. The Hono Worker therefore keeps download endpoints explicitly unavailable until a private media service is ready.

The required API, shared-secret authentication, streaming behavior, task-state compatibility, persistence requirements, and production readiness checklist are documented in [the media worker contract](docs/media-worker-contract.md). `MEDIA_WORKER_URL` and `MEDIA_WORKER_TOKEN` are configuration placeholders only; the download proxy is not wired yet. Do not enable production download routes until the contract tests and end-to-end streaming checks pass.

