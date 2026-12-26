# Rust dependency audit follow-up

## Current status

The Rust CI hygiene job on the migration branch currently fails at `cargo audit`.
The audit output from 2026-12-26 reports **19 vulnerability findings** and **8 allowed warnings**.
This is a dependency-tree issue in the existing Rust application; it is separate from the
Cloudflare Worker TypeScript build and test suite.

Do not treat the finding count as 19 distinct crates. Several advisories affect the same
transitive dependency and are grouped below by crate.

## Patched versions reported by cargo-audit

| Dependency in lockfile | Reported version | Minimum patched version reported |
|---|---:|---:|
| `ctutils` | 0.4.2 | 0.4.4 |
| `quinn-proto` | 0.11.16 | 0.11.19 |
| `quinn-udp` | 0.5.15 | 0.5.16 (within 0.5.x) |
| `rustls` | 0.23.45 | 0.23.46 |
| `rustls-webpki` | 0.103.15 | 0.103.16 (within 0.103.x) |
| `serde_json` | 1.0.151 | 1.0.157 |
| `url` | 2.5.8 | 2.5.9 |
| `webpki-roots` | 1.0.9 | 1.0.10 |
| `rustix` | 1.1.4 | 1.1.6 |
| `tokio` | 1.53.1 | 1.53.3 |

These are the minimum fixed versions stated by the audit output, not a claim that
upgrading the direct dependency declarations alone will update every transitive crate.
The lockfile dependency graph must be refreshed with Cargo and checked in a reproducible
environment.

## Warnings that need separate decisions

- `chrono 0.4.45` is reported as unmaintained; the advisory reports no fixed upgrade.
  Identify whether the project uses it directly or transitively before selecting a
  replacement or documenting a justified exception.
- `rustix 1.1.4` also has an unsoundness advisory, with 1.1.6 reported as patched.
- `tokio 1.53.1` has an unsoundness advisory, with 1.53.3 reported as patched.
- The audit also reports yanked versions of `chacha20`, `pin-project-lite`,
  `serde`, `serde_core`, and `serde_derive`. Determine why these exact versions
  remain selected before changing the lockfile.

## Safe remediation sequence

1. Inspect `cargo tree -i <crate>` for each affected dependency to identify direct
   parents and whether the dependency is optional or target-specific.
2. Update compatible dependency constraints or use targeted `cargo update -p <crate>`
   operations; do not hand-edit `Cargo.lock`.
3. Run `cargo check --all-targets --all-features --locked`,
   `cargo clippy --all-targets --all-features --locked -- -D warnings`,
   and `cargo nextest run --all-features --locked`.
4. Run `cargo audit` again and review any remaining warnings individually.
5. Commit the Cargo manifest/lockfile changes to
   `migration/hono-cloudflare-workers` only after the full checks pass.

Do not suppress the audit job, blanket-allow the advisories, or claim the Rust dependency
tree is clean while findings remain.
