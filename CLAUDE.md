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

- **Last session:** Session 3 / M2 (2026-08-06) — auth, RBAC, audit complete. See [docs/modules/auth.md](docs/modules/auth.md) and [ADR 0003](docs/decisions/0003-auth.md). Redis-backed opaque sessions (not JWT — instant revocation), argon2id passwords, TOTP 2FA with single-use recovery codes, Redis fixed-window rate limiting, append-only audit log with field-level before/after diffs. RBAC is a code-defined role matrix in `packages/shared`, enforced by `AuthzService` **at the service layer** (controllers additionally declare `@RequirePermission`). Services take an explicit `Actor`, so queue workers can act as `SYSTEM`. Domain event bus (`DomainEventsService`) established — every service write emits.
- **Previously (M1, Session 2):** core data model — now 31 tables, three migrations (`init`, `join_table_timestamps`, `auth_rbac_audit`). Seed: 50 products / 170 variants / 340 inventory levels across 2 locations (FL, TX) and 2 suppliers. [docs/modules/data-model.md](docs/modules/data-model.md).
- **Verified:** `pnpm lint` 5/5, `pnpm test` 5/5 (**125 tests**: 51 shared, 22 db, 48 api, 4 app), `pnpm build` 5/5. Also smoke-tested the built API: bootstrap script → login → `/me` 200, staff refused owner-only route with 403, audit rows written with IP.
- **Key tests:** staff cannot perform an owner-only action (over HTTP _and_ by direct service call); audit log records a variant price change with before/after; deactivation and password change revoke live sessions; customer sessions cannot reach admin routes under either cookie name; TOTP matches RFC 6238 published vectors; rate limiting blocks a correct password once tripped.
- **Environment notes:**
  - Node 24.19.0 + pnpm 11.20 (winget/npm, 2026-08-05). Docker Desktop 4.85.0 at `%LOCALAPPDATA%\Programs\DockerDesktop` — **not** on PATH by default; its CLI is at `%LOCALAPPDATA%\Programs\DockerDesktop\resources\bin\docker.exe`.
  - Containers do not auto-start: run `docker compose up -d` at the start of each session or the DB tests fail.
  - `prisma migrate dev` hangs when run non-interactively (it waits on a prompt). Use `prisma migrate deploy` in scripts; use `--create-only` when a migration needs hand-editing (e.g. adding a NOT NULL column to a populated table needs a DEFAULT for backfill).
  - `prisma migrate reset` is blocked for AI agents without explicit user consent. Test setup is deliberately non-destructive (create-if-absent + `migrate deploy` + seed); run reset by hand when you want a from-empty migration check.
  - API tests need `unplugin-swc` in `vitest.config.ts`: NestJS DI reads `emitDecoratorMetadata`, which esbuild (vitest's default) does not emit. SWC strips types without checking them, so **run `pnpm build` — tests passing does not mean it type-checks.**
  - API tests use Postgres `pgautohub_test` and Redis database index 15; `resetTestRedis` clears only this suite's key patterns.
- **Next up:** M3 — catalog + media (Session 4/5 prompts, merged per ADR 0002). `CatalogService.updateVariantPrice` is the M2 slice to build on; follow its shape (permission → mutation → audit → event).
- **Open questions:** none blocking M3.
- **Deferred from M2 (documented in auth.md):** password reset and customer email verification both need Resend (arrives M7); no CSRF token yet (mitigated by `sameSite=lax` + JSON-only content type).
