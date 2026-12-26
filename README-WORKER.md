# NovaFlix Cloudflare Worker (migration branch)

A parallel Hono + TypeScript backend is being introduced under `worker/`.
The existing Rust/Axum backend remains intact for rollback and feature
comparison. The Worker currently supports health diagnostics, D1-backed history
and favourites, history progress, settings persistence, provider capability
listing and enable/disable controls, TV playlist/channel management and the
allowlisted TV HLS proxy, plus generic HLS/DASH playback sessions backed by
Durable Objects. Generic playback is implemented but remains fail-closed until
the owner configures and reviews the exact `PLAYBACK_ALLOWED_HOSTS` list.
Download API routes now use a bounded, authenticated proxy to a separate media service; the service itself is not deployed, so downloads remain unavailable until it is implemented and configured. Unported provider adapters still require dedicated ports.

## Run locally

```sh
cd web
npm ci
npm run build
cd ../worker
npm install
npm run typecheck
npm test
npm run dev
```

For split frontend/API deployments, set `APP_ORIGIN` to the exact HTTPS origin
of the frontend. Leave it unset for same-origin deployment. Configure the D1
binding before production use; KV is only a temporary compatibility fallback.

See [worker/MIGRATION.md](worker/MIGRATION.md) for architecture, binding setup,
and the remaining feature-parity and deployment work.
