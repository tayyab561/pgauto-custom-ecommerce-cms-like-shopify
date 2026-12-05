# CLAUDE.md — Project Constitution

Custom single-store eCommerce platform replacing Shopify for an automotive
parts store (~1,500 SKUs: wheels in sets of 4 + car care; US B2C; two dropship
suppliers; per-location stock FL/TX). Solo developer (JS/TS background).

Read before any work: [docs/decisions/0001-stack.md](docs/decisions/0001-stack.md),
[docs/decisions/0002-scope.md](docs/decisions/0002-scope.md),
[docs/architecture.md](docs/architecture.md).

## Stack (ADR 0001 — do not relitigate)

- Monorepo: pnpm workspaces + Turborepo
- API: NestJS (REST), zod validation, BullMQ workers (same codebase, `src/worker.ts` entrypoint)
- DB: PostgreSQL via Prisma (`packages/db`); Redis for queues/cache/rate limits
- Storefront: Next.js (SSR/ISR); Admin: Next.js + Refine + shadcn/ui
- Media: S3-compatible (MinIO in dev); Payments: Stripe (+ Stripe Tax); Email: Resend
- Dev: Docker Compose on Windows 11 + WSL2

## Directory layout

```
apps/api  apps/storefront  apps/admin
packages/db  packages/shared
docs/decisions  docs/modules
```

## Conventions

- TypeScript strict mode everywhere. No `any` without an inline justification comment.
- Naming: DB tables/columns `snake_case`; TS `camelCase`; types/classes `PascalCase`; files `kebab-case.ts`.
- API routes: `/api/v1/...`, plural resources (`/products/:id/variants`).
- Validation with zod at every boundary (HTTP, queue payloads, CSV rows, webhooks). Schemas live in `packages/shared`.
- Domain events: past tense, dot-namespaced (`order.paid`, `inventory.changed`), typed in `packages/shared`.
- Migrations via Prisma Migrate only; never edit an applied migration.
- Every table: `created_at`/`updated_at`. Soft deletes only where justified in the data-model doc.
- Money: integer minor units + currency column. `packages/shared` money utils are the only place arithmetic on money lives.

## Testing policy

- Runner: Vitest. Integration tests hit real Postgres/Redis via Docker Compose (Testcontainers acceptable later).
- Every module ships with tests proving its exit criteria; untested code is not done.
- Storefront list/detail endpoints get query-count assertions — an N+1 is a failing test.
- Security-relevant behavior (authz denial, tampered prices, webhook replay, supplier cross-contamination, anomaly halt) gets explicit tests, not incidental coverage.

## Rules

- Build ONE module per session. Never start the next without me saying so.
- No feature ships without tests. Untested code is not done.
- Money is integer minor units. No floats, ever.
- All writes go through the service layer and emit a domain event.
- Never trust client input for prices, totals, quantities, or permissions.
- Long-running work goes in a queue, never the request cycle.
- Storefront availability, feed availability, and inventory truth come from ONE
  service. They can never disagree.
- No new dependency without justifying it against the standard library first.
- Tell me when I'm asking for something that's a bad idea.
- If the honest answer is "buy this, don't build it," say so.

## Never do

- No ORM queries from controllers or UI apps — service layer only.
- No live evaluation of rule-based logic in request hot paths (materialize + refresh via jobs).
- No secrets in code or logs; `.env.example` documents every variable.
- No skipping the supplier-sync anomaly halt, dry-run, or ledger — under any deadline.
- No feed generation path that bypasses `AvailabilityService`.

## Module order (ADR 0002)

M0 scaffold → M1 data model → M2 auth/RBAC/audit → M3 catalog+media →
M4 inventory+supplier sync ⭐ → M5 cart/checkout → M6 payments (Stripe) →
M7 orders/fulfillment → M8 storefront+SEO → M9 GMC feed ⭐
Hardening pass every 2–3 modules; pre-launch pass (security/observability/deploy) at the end.

## Current Status

- **Last session:** Session 4/5 / M3 (2026-12-05) — catalog + media complete. See [docs/modules/catalog.md](docs/modules/catalog.md) and [docs/modules/media.md](docs/modules/media.md). Products with option types and variants (SKU uniqueness, one value per option in declared order, max 250 variants, unique handles, inventory item per variant). Two-phase CSV import (analyze = dry run writing only a report → explicit apply that re-diffs) and export. Media library in S3/MinIO: magic-byte type check, SHA-256 dedupe, decompression-bomb limit, WebP/AVIF derivatives generated in the BullMQ worker (`src/worker.ts`, concurrency 1). New migration `media_library_and_imports`. Fixed a bug where every multi-option product was rejected (validation must use `combinationKey`, not a hand-rolled join).
- **Previously:** M2 (Session 3) — auth, RBAC, audit: Redis opaque sessions, argon2id, TOTP 2FA, rate limiting, append-only audit log, `AuthzService` enforcing at the service layer, services take an explicit `Actor` ([auth.md](docs/modules/auth.md), [ADR 0003](docs/decisions/0003-auth.md)). M1 (Session 2) — core data model, seed of 50 products / 170 variants across FL and TX ([data-model.md](docs/modules/data-model.md)).
- **Verified:** `pnpm lint` 5/5, `pnpm build` 5/5, `pnpm test` 7/7 (**192 tests**: 90 shared, 22 db, 76 api, 4 app). API suite passes on repeated runs against the same test database.
- **Key tests:** two-option products accepted and out-of-order values refused; duplicate SKUs refused; decimal price refused at the boundary; admin product list has the same query count for 2 and 8 products; import dry run writes nothing, apply skips error rows and audits; non-image bytes and oversized images refused; derivatives never upscale; attached media can't be deleted.
- **Dev MinIO image:** `minio/minio` is no longer pullable. Compose uses `cgr.dev/chainguard/minio:latest` (same server, no shell/curl, so no healthcheck).
- **Environment notes:**
  - Node 24.19.0 + pnpm 11.20 (winget/npm, 2026-08-05). Docker Desktop 4.85.0 at `%LOCALAPPDATA%\Programs\DockerDesktop` — **not** on PATH by default; its CLI is at `%LOCALAPPDATA%\Programs\DockerDesktop\resources\bin\docker.exe`.
  - Containers do not auto-start: run `docker compose up -d` at the start of each session or the DB tests fail.
  - `prisma migrate dev` hangs when run non-interactively (it waits on a prompt). Use `prisma migrate deploy` in scripts; use `--create-only` when a migration needs hand-editing (e.g. adding a NOT NULL column to a populated table needs a DEFAULT for backfill).
  - `prisma migrate reset` is blocked for AI agents without explicit user consent. Test setup is deliberately non-destructive (create-if-absent + `migrate deploy` + seed); run reset by hand when you want a from-empty migration check.
  - API tests need `unplugin-swc` in `vitest.config.ts`: NestJS DI reads `emitDecoratorMetadata`, which esbuild (vitest's default) does not emit. SWC strips types without checking them, so **run `pnpm build` — tests passing does not mean it type-checks.**
  - API tests use Postgres `pgautohub_test` and Redis database index 15; `resetTestRedis` clears only this suite's key patterns. `TEST_REDIS_URL` overrides the Redis host (must end in `/15`). The test DB persists between runs, so tests must not assert exact handles from fixed titles.
  - The worker runs from the build (`node dist/worker.js`); `src/worker.ts` can't run directly because of decorators.
- **Next up:** M3 is done, so the ADR 0002 hardening pass (due every 2–3 modules) comes before M4 — inventory + supplier sync ⭐. The CSV import's analyze → apply flow is the pattern supplier sync's dry run should follow.
- **Open questions:** none blocking.
- **Deferred from M3 (documented in catalog.md / media.md):** orphaned-media cleanup is implemented but never scheduled and writes no audit entry; no HTTP-level test for the import upload route; CSV import can't create option types.
- **Deferred from M2 (documented in auth.md):** password reset and customer email verification both need Resend (arrives M7); no CSRF token yet (mitigated by `sameSite=lax` + JSON-only content type).
