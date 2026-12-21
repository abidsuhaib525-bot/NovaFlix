# NovaFlix Cloudflare Worker (migration branch)

A parallel Hono + TypeScript backend is being introduced under `worker/`.
The existing Rust/Axum backend remains intact for rollback and feature
comparison. The Worker is not yet a feature-complete replacement: provider
scraping, playback proxying, and media downloads still require dedicated ports.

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

See [worker/MIGRATION.md](worker/MIGRATION.md) for architecture, binding setup,
and the complete list of remaining work.
