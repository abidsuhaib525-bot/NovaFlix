# NovaFlix Cloudflare Worker (migration branch)

A parallel Hono + TypeScript backend is being introduced under `worker/`.
The existing Rust/Axum backend remains intact for rollback and feature
comparison. The Worker currently supports health diagnostics, D1-backed history
and favourites, history progress, settings persistence, provider capability
listing and enable/disable controls. Provider scraping, playback proxying, and
media downloads still require dedicated ports.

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
