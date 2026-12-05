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

- **Last session:** Session 7 / M5 (2026-12-05) — cart + checkout complete (not yet committed). See [docs/modules/cart-checkout.md](docs/modules/cart-checkout.md). Quantity rules on products (wheels 4/4) materialized into `variant_availability` (fewer than min sellable = OUT_OF_STOCK for page/feed/cart). Carts priced only via `AvailabilityService.forVariants`; guest token opens only guest carts, customer carts by session, lazy merge on sign-in. Checkout holds stock 15 min via `inventory_reservations`; `apps/api/src/inventory/inventory-reservations.ts` is the only writer of `reserved` (levels locked in one id-ordered statement). Place order: `Idempotency-Key` scoped to checkout, server total must equal `expectedTotalMinor`, one PENDING order per checkout, holds passed to the order for 60 min; sweep job (every minute) releases lapsed holds and cancels unpaid orders. Rule-based shipping rates (FLAT/PRICE/WEIGHT + free threshold). Tax = `TaxCalculator` seam, `TAX_PROVIDER=none` (zero tax, refused in production) until Stripe Tax in M6. Migration `cart_checkout_reservations` (3 tables → 41), applied to `pgautohub_test` only.
- **Previously (M4):** Session 6 — inventory + supplier sync ⭐ ([inventory.md](docs/modules/inventory.md)), commit 5a3d345.
- **Previously:** Hardening pass 1 (Session 5, commit 37ac24b) — 19 findings fixed ([hardening-1.md](docs/modules/hardening-1.md)): `JobActorService`, strict zod job payloads, audit inside the write's transaction, `audit_logs` append-only, compare-and-set import apply, `importRowSchema`, 2FA/session fixes. M3 (Session 4) — catalog + media ([catalog.md](docs/modules/catalog.md), [media.md](docs/modules/media.md)). M2 (Session 3) — auth, RBAC, audit ([auth.md](docs/modules/auth.md), [ADR 0003](docs/decisions/0003-auth.md)). M1 (Session 2) — core data model ([data-model.md](docs/modules/data-model.md)).
- **Verified:** `pnpm lint` 5/5, `pnpm build` 5/5, `tsc --noEmit` for `apps/api`, `pnpm test` 7/7 (**340 tests**: 147 shared, 25 db, 164 api, 4 app). API suite green on repeated runs against the same test database. 1,500-row sync: analyze ≈ 1 s, apply ≈ 8 s, rollback ≈ 2 s.
- **Key tests (M4):** each anomaly halts and a halted run can't be applied (API or forged job); a clean preview halts at apply if stock moved; B's SKUs/MPNs in A's file change nothing of B's; DB rejects a cross-supplier ledger row; rollback compensates, clamps at 0, restores costs; on_hand = Σ ledger after adjust/apply/rollback; ledger refuses UPDATE/DELETE/TRUNCATE; STAFF/FULFILLMENT refused at service and HTTP; constant query counts on levels/ledger/availability/sync-run lists; a stock change reaches page and feed renderings together only via the refresh job.
- **Dev MinIO image:** `minio/minio` is no longer pullable. Compose uses `cgr.dev/chainguard/minio:latest` (same server, no shell/curl, so no healthcheck).
- **Environment notes:**
  - Node 24.19.0 + pnpm 11.20 (winget/npm, 2026-08-05). Docker Desktop 4.85.0 at `%LOCALAPPDATA%\Programs\DockerDesktop` — **not** on PATH by default; its CLI is at `%LOCALAPPDATA%\Programs\DockerDesktop\resources\bin\docker.exe`.
  - Containers do not auto-start: run `docker compose up -d` at the start of each session or the DB tests fail.
  - `prisma migrate dev` hangs when run non-interactively (it waits on a prompt). Use `prisma migrate deploy` in scripts; use `--create-only` when a migration needs hand-editing (e.g. adding a NOT NULL column to a populated table needs a DEFAULT for backfill).
  - `prisma migrate reset` is blocked for AI agents without explicit user consent. Test setup is deliberately non-destructive (create-if-absent + `migrate deploy` + seed); run reset by hand when you want a from-empty migration check.
  - API tests need `unplugin-swc` in `vitest.config.ts`: NestJS DI reads `emitDecoratorMetadata`, which esbuild (vitest's default) does not emit. SWC strips types without checking them, so **run `pnpm build` — tests passing does not mean it type-checks.**
  - API tests use Postgres `pgautohub_test` and Redis database index 15; `resetTestRedis` clears only this suite's key patterns. `TEST_REDIS_URL` overrides the Redis host (must end in `/15`). The test DB persists between runs, so tests must not assert exact handles from fixed titles, and unique fixtures must use the harness's `RUN_TOKEN` (pid + random), never `process.pid` alone — Windows reuses pids. `test/inventory-fixtures.ts` builds a throwaway supplier + warehouse + profile + stock per test.
  - The worker runs from the build (`node dist/worker.js`); `src/worker.ts` can't run directly because of decorators.
- **Next up:** M6 — payments (needs the user's go-ahead): Stripe Tax calculator behind `TaxCalculator`, PaymentIntent, webhook commits reservations as a ledger SALE (on_hand and reserved together), late payment on a CANCELLED order. Hardening pass 2 due after M6.
- **Known bug (pre-M5, not fixed):** `updateProductSchema` = `createProductSchema.partial()`, and zod 4 still applies defaults, so `PATCH /products/:id {title}` resets `status` to DRAFT and wipes `categoryIds`.
- **Open questions:** (1) A halted sync run can never be forced through, so a genuine mass sell-out or a >50% supplier repricing needs split files or manual adjustments — decide whether an owner-only, audited acknowledgement is ever wanted. (2) v1's exit criterion ("suppliers syncing daily, zero manual spreadsheet work") needs a scheduled URL/SFTP pull, which ADR 0002 lists as v2 — needs a decision before launch.
- **Deferred (documented in inventory.md, hardening-1.md, catalog.md, auth.md):** sync halt alert is an event + log warning until Resend (M7); CSV only (no XLSX); CSV import can't create option types; no CSRF token (mitigated by `sameSite=lax` + JSON-only mutations; the multipart upload routes rely on `sameSite=lax` alone); password reset and customer email verification need Resend (M7); the browser cookie's `Max-Age` isn't refreshed on use.
