# Cloudflare deployment checklist

This is a runbook only. No Cloudflare resources have been created, no secrets have been set, and no deployment has been performed.

## 1. Create and bind D1

From the `worker/` directory:

```bash
npx wrangler d1 create novaflix
```

Copy the generated database ID into `worker/wrangler.jsonc` under the `NOVAFLIX_DB` binding. Do not commit credentials or account tokens.

Apply migrations locally first:

```bash
npx wrangler d1 migrations apply novaflix --local
```

After reviewing the local schema and confirming the target database is correct, apply to the remote database:

```bash
npx wrangler d1 migrations apply novaflix --remote
```

Production should use D1. KV is only a temporary compatibility fallback and should not be treated as the primary store for concurrent writes.

## 2. Configure Cloudflare Access

Create an Access application for the Worker/API hostname and an owner-only allow policy. The Access policy is the first gate; the Worker independently verifies the JWT.

Configure these values in the Cloudflare Worker settings:

- `CF_ACCESS_ISSUER`: the team's HTTPS Access issuer URL.
- `CF_ACCESS_AUD`: the exact audience tag for this Access application.
- `CF_ACCESS_ALLOWED_EMAILS`: comma-separated owner email allowlist.
- `APP_ORIGIN`: the exact frontend origin allowed by CORS.
- `APP_ENV=production`.
- Do not set `ACCESS_AUTH_DISABLED=true` in production.

The health route is public; all `/api/*` routes except health require Access authentication.

## 3. Configure source authorization

- Keep `DRAMACHI_AUTHORIZED` unset unless the owner has confirmed the source is authorized for the intended use. Only then may it be set to literal `true`.
- Set `DRAMACHI_API_URL` only to the approved HTTPS API origin.
- `TV_ALLOWED_HOSTS` must contain exact approved HTTPS playlist-file hostnames.
- `TV_STREAM_ALLOWED_HOSTS` must contain exact approved HTTPS channel/segment hostnames.
- No wildcard or suffix host matching is supported. Redirects are rejected.
- Do not add a source simply because its API or media URL happens to work. Confirm the rights and applicable terms first.

## 4. Build and deploy

From the repository root:

```bash
cd web
npm ci
npm run build
cd ../worker
npm ci
npm run typecheck
npm test
npx wrangler deploy
```

The deployment command above is intentionally documented but has not been run. Run it only after the D1 binding, Access policy, source authorization, and production variables have been reviewed by the owner.

## 5. Post-deployment verification

- Confirm `GET /api/health` reports the expected storage backend.
- Confirm unauthenticated API requests return 401 and an authenticated non-allowlisted email returns 403.
- Confirm the owner can read and update settings.
- Confirm TV playlists fetch only from exact allowlisted hosts and HLS references remain on the Worker proxy.
- Generic HLS/DASH playback session and proxy routes are implemented, but session creation must remain unavailable until the owner supplies and reviews the exact `PLAYBACK_ALLOWED_HOSTS` values and verifies DNS destinations. Do not use wildcard hosts or enable providers solely because the proxy can fetch them.
- Downloads and provider adapters that are still marked unported must remain unavailable; do not confuse generic playback proxy completion with provider resolver or download parity.
- Keep the Rust/Docker deployment available as rollback until API parity and real integration checks are signed off.
