# Provider porting boundaries and implementation plan

This note records the source-level constraints found while reviewing the Rust provider clients before wiring them into the Cloudflare Worker. It is intentionally conservative: a route is not considered migrated merely because its parser exists.

## 1. MovieBox

### Existing Rust behavior

The Rust implementation is a stateful signed client, not a collection of ordinary JSON endpoints.

- `src/providers/moviebox/crypto.rs` creates the client token, canonical request string, HMAC-MD5 signature, client-build stamp, client-info header, and optional bearer authorization.
- The canonical signature includes the uppercase method, Accept, Content-Type, body byte length, timestamp, MD5 of the bounded body prefix, and a query-sorted URL path.
- `src/providers/moviebox/client.rs` first attempts a tab-operating request to absorb an `x-user` session, then falls back to visitor login. It retries selected upstream statuses, invalidates stale tokens, and retries with a fresh session.
- `src/providers/moviebox/session.rs` extracts user ID and expiry claims from the visitor JWT and persists the session to a local cache file.
- `src/providers/moviebox/h5.rs` has a separate H5/player-domain fallback path.

### Worker requirements before activation

1. Store the mobile signing key, client-build certificate hash, salt, and any upstream credentials only as Cloudflare secrets. Never copy values from local Rust configuration into source, fixtures, logs, or public Wrangler vars.
2. Port the canonicalization and signature algorithm with deterministic tests using dummy keys and fixed timestamps. Cover repeated query parameters, encoded query values, body byte length, body truncation, and malformed URLs.
3. Replace the local file session cache with a concurrency-safe shared session store. Define expiry, refresh locking, stale-token invalidation, and failure behavior across Worker isolates. Do not assume in-memory module state is durable or shared.
4. Port host rotation, bounded timeouts, response-size limits, status handling, and the exact `x-user` response-header parsing.
5. Port H5 fallback as a separate tested flow. Do not silently report success when the signed API path and H5 fallback both fail.
6. Wire search, details, resources, captions, and stream routes only after the client and session lifecycle are tested end to end.

The Worker has `nodejs_compat` enabled, but that alone does not prove a particular Node crypto import or algorithm is compatible with the deployed runtime. Verify the chosen implementation in the Worker build and runtime tests. Keep all secret-dependent behavior disabled until secrets are configured.

## 2. BDIX providers

### DhakaFlix

The Rust client has a fixed server list under `172.16.50.x` and sends its search and item requests directly to those private addresses. Those addresses are private LAN space, not public service endpoints. A public Cloudflare Worker cannot reach a viewer's local ISP network or inherit that viewer's BDIX routing.

**Required architecture:** run a small BDIX gateway on a machine that is actually connected to the relevant ISP/BDIX network, then expose only a narrowly scoped authenticated API to the Worker through a secured outbound tunnel or equivalent private connectivity. The gateway should own the private server list and should never accept arbitrary target URLs from callers.

### CircleFTP

The Rust client calls `http://new.circleftp.net:5000/api` and uses the posts endpoint for search/details. Movie files are returned as direct links and size checks use HEAD requests. Although the API hostname is public-looking, the provider is categorized as BDIX and the media route may depend on ISP peering. Public DNS reachability alone does not establish that Cloudflare egress can access the intended BDIX route or that the source permits this use.

Before a Worker adapter is enabled, verify source authorization, the actual network path from the deployed Worker, whether direct media links are usable from the target audience, and whether the upstream permits automated access. If ISP-specific routing is required, use the same BDIX gateway boundary as DhakaFlix.

### Gateway security contract

A future BDIX gateway must:

- Authenticate Worker-to-gateway requests with a secret that is never returned to the browser.
- Expose fixed operations (search, details, list releases), not a generic URL fetch or proxy endpoint.
- Validate provider IDs, season and episode bounds, query lengths, and response sizes.
- Restrict upstream destinations to configured BDIX hosts and reject redirects to unapproved hosts.
- Apply short timeouts, concurrency limits, response-size limits, and caching where appropriate.
- Return normalized NovaFlix catalog/details/release objects; do not expose internal LAN addresses to the public API.
- Keep direct media delivery separate from catalogue lookup and document whether playback must happen from the user's ISP network.

No gateway binding or BDIX route is implemented by this document. Both BDIX providers remain unavailable in the Worker until the network-side component and end-to-end tests exist.

## 3. 4KHDHub mirror resolution

The Rust resolver currently has separate HubCloud, HubDrive, and GreenMotors extraction paths, plus PixelDrain and Watch Online candidate handling. The Worker has the search/details/release adapters, but it does not yet port the full resolver chain.

When porting it:

- Use exact hostname or carefully bounded subdomain matching. Do not copy substring checks such as `host.contains("hubcloud.")`, which can accept deceptive hostnames.
- Parse every extracted URL and require HTTPS, a public hostname, no credentials, and an approved resolver domain before fetching it.
- Reject redirects or validate every redirect hop against the same allowlist.
- Bound HTML response bytes, request duration, redirect count, and the number of extracted candidates.
- Treat decoded URLs as untrusted input and validate them again after every decoding/unwrapping step.
- Keep resolver discovery separate from media-byte proxying and download execution.
- Add fixtures for deceptive hostnames, private IPs, redirect escapes, malformed encoded payloads, duplicate candidates, and oversized pages.

Do not port resolver code that relies on local processes, arbitrary shell execution, or unbounded downloads into the Worker.

## 4. Current migration status

- MovieBox response adapters: implemented and tested; parser-only.
- MovieBox signed client, visitor-session lifecycle, H5 fallback, and live route wiring: not implemented.
- 4KHDHub search/details/release adapters: implemented; full mirror resolver chain: not implemented.
- DhakaFlix: requires a gateway on the private BDIX network.
- CircleFTP: requires source/network validation and may require the same gateway.
- BDIX Worker routes: not implemented; providers must remain unavailable.

These are deliberate blockers, not completed features. Do not enable a provider in settings until its actual request path and playback behavior work in the deployed architecture.
