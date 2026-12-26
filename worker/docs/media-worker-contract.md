# Media Worker Contract

## Purpose

Cloudflare Workers should remain the public API and control plane. They are not the download execution environment: they cannot provide the existing Rust downloader's durable local filesystem, long-running range transfers, or saved-file paths. Download execution therefore remains a separate, private media service until a compatible object-storage-based implementation replaces it.

This document defines the boundary before any proxy or deployment wiring is added. It does not claim that the media service is already implemented or deployed.

## Deployment boundary

- The browser talks only to the NovaFlix Hono Worker.
- The Hono Worker validates the Cloudflare Access identity and forwards permitted download operations to the private media service.
- The media service is not publicly exposed. It must be reachable from the Worker over HTTPS.
- The Worker stores the media service base URL in `MEDIA_WORKER_URL` and its shared credential in the secret `MEDIA_WORKER_TOKEN`.
- The media service validates the credential on every request using `X-NovaFlix-Media-Token`. It must compare secrets in constant time and reject missing or invalid credentials.
- The token must never be returned by `/api/health`, frontend settings, error responses, or logs.

## API compatibility

The media service must preserve the existing Rust download API contract:

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/downloads` | Return `{ tasks, active }` snapshot |
| POST | `/api/downloads` | Resolve a provider release and enqueue a server-side task |
| DELETE | `/api/downloads` | Clear finished and failed tasks |
| GET | `/api/downloads/stream` | Server-sent progress events |
| GET | `/api/downloads/direct` | Stream a direct-file source to the browser |
| GET | `/api/downloads/:id/file` | Stream a completed server-side file |
| POST | `/api/downloads/:id/pause` | Pause while retaining resumable partial data |
| POST | `/api/downloads/:id/resume` | Resume a paused task |
| POST | `/api/downloads/:id/cancel` | Cancel and discard partial data |
| DELETE | `/api/downloads/:id` | Remove task metadata without deleting a completed file |

The JSON task shape and status values must remain compatible with the Rust `DownloadTask` and `TaskState` types. Unknown task IDs return 404. Invalid provider or subject input returns 400. An unavailable media service returns a stable 503 response from the public Worker.

## Streaming requirements

- Progress remains SSE with `text/event-stream`, event name `progress`, and JSON event data.
- The Worker must stream SSE and media response bodies without buffering them.
- The Worker must preserve status and only the safe response headers needed by clients: `Content-Type`, `Content-Length`, `Content-Range`, `Accept-Ranges`, `Content-Disposition`, and `Cache-Control`.
- Direct and saved-file downloads must preserve byte-range behavior where supported.
- The Worker must not cache download, SSE, or file responses.
- Client disconnects must cancel the upstream response body where the runtime supports cancellation.

## Request limits and forwarding

- JSON control-plane request bodies are limited to 256 KiB and must be rejected with 413 when larger.
- Forward only the expected method, path, query string, and content type. Never forward the browser's Cloudflare Access assertion or arbitrary hop-by-hop headers to the media service.
- Add `X-NovaFlix-Media-Token` from the Worker secret and a request ID for tracing.
- Do not accept a media-service URL from a browser request. The upstream origin is configuration-only.
- The media service must not follow arbitrary redirects for provider downloads without applying the same approved-host and redirect validation policy used by playback.
- Do not expose filesystem paths in public task responses. The public `path` field should be null or omitted; completed files are retrieved only through the task file route.

## Runtime and persistence requirements

- Limit concurrent transfers to two initially, matching the existing Rust service's memory budget.
- Retain no more than 200 task records and bound progress fan-out.
- Queue state must survive process restarts if the deployment promises durable downloads. If the selected host cannot persist task state and partial files, it must report that limitation rather than claiming durable resume.
- A deployment must define a persistent download directory or object-storage target, free-space monitoring, cleanup policy, and backup/retention policy before enabling downloads.
- Pause, resume, cancel, and remove must be race-safe and idempotent where possible.

## Readiness checklist

- [ ] A private HTTPS media service is deployed.
- [ ] The service validates `X-NovaFlix-Media-Token`.
- [ ] All listed routes pass contract tests against the Rust API behavior.
- [ ] SSE and large file responses stream end-to-end without buffering.
- [ ] Range requests work for direct and completed-file downloads.
- [ ] The service persists task metadata and partial files across restarts, or explicitly reports non-durable behavior.
- [ ] Worker proxy tests cover missing configuration, authentication failure, upstream errors, streaming, and body limits.
- [ ] Production secrets and service URL are configured without committing credentials.
- [ ] End-to-end tests pass before download routes are enabled in production.

## Current status

The Hono Worker now wires the download routes to a private media-service proxy. It fails closed unless `MEDIA_WORKER_URL` is a public HTTPS origin and `MEDIA_WORKER_TOKEN` is configured; it forwards only the configured token, request ID, expected content type, and a validated single byte range. JSON control bodies are capped at 256 KiB, upstream redirects are rejected, response headers are allowlisted, and file/SSE bodies stream without buffering. The media service itself is still not deployed, so these routes return a stable 503 until the owner configures it. The proxy tests cover configuration, request validation, credential isolation, range forwarding, streaming, response-header filtering, redirects, and upstream failures.
