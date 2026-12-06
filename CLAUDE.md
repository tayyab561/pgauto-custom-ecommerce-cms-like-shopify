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

- **Last session:** Session 12 / Hardening pass 3 over M7–M8 (2026-12-06), committed right after M8. See [hardening-3.md](docs/modules/hardening-3.md). Five findings fixed, each with a test:
  - Cancelling a paid order now tells the supplier. An unsent work order is withdrawn; a sent one gets a `supplier_order_cancelled` email.
  - `settleRefund` locks the order first: order → refund → payment, matching staff refund and cancel. This removes a deadlock.
  - `trust proxy` is private networks only (`TRUST_PROXY` overrides it; "true" is refused). Next's rewrite proxy does **not** add `X-Forwarded-For`; the earlier storefront.md claim was wrong.
  - The discount minimum-spend message is formatted by the money utils.
  - Migration `order_totals_checks`: `orders_totals_add_up` and `order_lines_total_is_quantity_times_price` (still 47 tables).
- **Previously (M8):** Session 11 — storefront + SEO (2026-12-06), commit 7170659. See [storefront.md](docs/modules/storefront.md).
  - **Read API** `GET /api/v1/storefront/{products,products/:slug,categories/:slug,collections/:slug,nav,sitemap}`: public, service layer only, zod contracts in `packages/shared/src/schemas/storefront.ts` (the API tests and the storefront both parse with them).
  - **Visibility:** pages need ACTIVE + `published_at` in the past. Listings also need a variant with an offer, so an unrefreshed product is never listed. An UNAVAILABLE variant has `priceMinor: null` and no JSON-LD offer. No cost, supplier, warehouse or stock count is ever returned.
  - **One truth:** status and price come from `AvailabilityService.forVariants`. The listing SQL reads `variant_availability` only to filter and sort. Product pages are rendered per request with no cache, so the buy box and JSON-LD always match the snapshot (ISR could disagree with the feed).
  - **Search:** Postgres FTS (`websearch_to_tsquery`, at query time) + `ILIKE`/`<%` on a `pg_trgm` GIN index + exact SKU/MPN. Brand facets ignore the brand filter. Sorts: featured (collection position), newest, price, title, relevance.
  - **Storefront pages:** home, `/categories/:slug`, `/collections/:slug` (falls back to a category → 308), `/products/:slug` (variant chips, sets of 4, quantity picker from `quantityChoices`), `/search`, `/cart`, `/checkout` (Idempotency-Key per checkout in sessionStorage, `expectedTotalMinor`, discount codes, Stripe Payment Element via a hand-written loader in `lib/stripe-js.ts`), `/orders/status/:id/:token` (polls until the webhook marks it PAID), account pages (history, `#token=` reset and verify).
  - **Same-origin proxy:** the browser calls `/api/v1/...` on the storefront. `next.config.ts` rewrites an allowlist (`carts/current`, `checkouts`, `auth/customer`, `account`, `order-status`, `storefront`) to `API_URL`. Admin and webhook routes aren't reachable through it.
  - **SEO:** metadata/canonical (`?variant=` and filters dropped, `?page=` kept), Product/Offer JSON-LD (decimal price from cents via new `toDecimalString`, `eligibleQuantity` 4 for wheels), BreadcrumbList, `sitemap.xml`, `robots.txt`, noindex on private pages. Shopify redirects in `lib/legacy-redirects.ts`.
  - **API change:** the checkout view has `orderStatusPath` and the place-order `order` has `statusPath`, for the placing shopper only (Stripe `return_url`).
  - **Shared:** new browser-safe entry `@pgautohub/shared/browser` (the main entry pulls in argon2; a test keeps it zod-only). `package.json` gained `exports`.
  - **Data:** migration `storefront_search` (`pg_trgm` + `products_title_trgm_idx`; still 47 tables), applied to `pgautohub_test` only. No new external dependency (storefront gained workspace `@pgautohub/shared` and `zod`). New storefront env vars: `API_URL`, `NEXT_PUBLIC_SITE_URL`, `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY`.
- **Previously (M7):** Session 10 (2026-12-06), commit c3537f5 — orders, fulfilment, refunds, discounts, email ([orders.md](docs/modules/orders.md)). On `order.paid`: shipments per warehouse, confirmation email, supplier work orders. Ship/deliver with derived status. Admin order views, customer history, HMAC order-status link (`ORDER_LINK_SECRET`). Staff refunds via `payments.reconcile` (reverses Stripe Tax). Dashboard refunds and disputes from webhooks. Cancel restocks and refunds. Discount codes (usage limit under a row lock). `email_outbox` sent by `email.send` via Resend. Customer password reset and email verification. Migration `orders_fulfillment` (→ 47 tables).
- **Previously (Hardening pass 2):** Session 9 (2026-12-05), commit 853b8f7 — 6 findings in M3–M6 fixed, each with a test ([hardening-2.md](docs/modules/hardening-2.md)). PATCH product no longer resets status/categories (`productFieldsSchema`, no defaults in update). Sync apply/rollback lock levels in id order (no deadlock with checkout). Stripe Tax cache scoped per checkout (`TaxRequest.scope`), so two orders never share a calculation. Tax errors no longer 500 checkout: view shows `taxError`, place order → 422 `TAX_ADDRESS_INVALID` / 503 `TAX_UNAVAILABLE`. Per-IP rate limits on cart and checkout routes. Sync apply verifies the file's sha256 against the upload. No migration, no new dependency.
- **Previously (M6):** Session 8 — payments (Stripe), commit 8778e75. See [docs/modules/payments.md](docs/modules/payments.md). `PaymentGateway` interface + `StripeGateway` (`stripe` SDK). `POST /checkouts/:id/payment` (empty body) creates one PaymentIntent per order for the stored total. `POST /webhooks/stripe`: raw-body signature check, zod payloads, exactly-once via `payment_webhook_events (gateway, event_id)` written in the effect's transaction. Success: order PAID, reservations COMMITTED (`commitForOrder`), `SALE` ledger row (`recordSale`), one transaction. Declines keep the hold; cancelled intents release it. Late payment after the sweep: re-reserve, else full refund (owner-confirmed). Refunds, voids and Stripe Tax transactions run only in the `payments.reconcile` job. `TAX_PROVIDER=stripe` = Stripe Tax. New `payment:read` permission. Migration `payments` (→ 42 tables), applied to `pgautohub_test` only.
- **Previously (M5):** Session 7 — cart + checkout, commit 925664b ([cart-checkout.md](docs/modules/cart-checkout.md)). Quantity rules on products (wheels 4/4) materialized into `variant_availability` (fewer than min sellable = OUT_OF_STOCK for page/feed/cart). Carts priced only via `AvailabilityService.forVariants`; guest token opens only guest carts, customer carts by session, lazy merge on sign-in. Checkout holds stock 15 min via `inventory_reservations`; `apps/api/src/inventory/inventory-reservations.ts` is the only writer of `reserved` (levels locked in one id-ordered statement). Place order: `Idempotency-Key` scoped to checkout, server total must equal `expectedTotalMinor`, one PENDING order per checkout, holds passed to the order for 60 min; sweep job (every minute) releases lapsed holds and cancels unpaid orders. Rule-based shipping rates (FLAT/PRICE/WEIGHT + free threshold). Tax = `TaxCalculator` seam, `TAX_PROVIDER=none` (zero tax, refused in production) until Stripe Tax in M6. Migration `cart_checkout_reservations` (3 tables → 41), applied to `pgautohub_test` only.
- **Previously (M4):** Session 6 — inventory + supplier sync ⭐ ([inventory.md](docs/modules/inventory.md)), commit 5a3d345.
- **Previously:** Hardening pass 1 (Session 5, commit 37ac24b) — 19 findings fixed ([hardening-1.md](docs/modules/hardening-1.md)): `JobActorService`, strict zod job payloads, audit inside the write's transaction, `audit_logs` append-only, compare-and-set import apply, `importRowSchema`, 2FA/session fixes. M3 (Session 4) — catalog + media ([catalog.md](docs/modules/catalog.md), [media.md](docs/modules/media.md)). M2 (Session 3) — auth, RBAC, audit ([auth.md](docs/modules/auth.md), [ADR 0003](docs/decisions/0003-auth.md)). M1 (Session 2) — core data model ([data-model.md](docs/modules/data-model.md)).
- **Verified:** `pnpm lint` 5/5, `pnpm build` 5/5, `tsc --noEmit` for `apps/api`; **589 tests** after hardening pass 3 (200 shared, 25 db, 300 api, 62 storefront, 2 admin). Two flakes in older tests, both green when re-run: db `seed.test.ts` counts products in `pgautohub_test` while the API suite writes to it (turbo runs packages in parallel), and the products N+1 test occasionally counts a stray query from its own seeding. Tests never call Stripe: the gateway is faked at the interface, and webhook parsing uses the real SDK signature check. API suite green on repeated runs against the same test database. 1,500-row sync: analyze ≈ 1 s, apply ≈ 8 s, rollback ≈ 2 s.
- **Key tests (M8):** drafts/archived/scheduled/unpublished are 404 and missing from listings and the sitemap; an unrefreshed product is unlisted and priceless; card and page show the snapshot price until a refresh; sold out drops out of `inStock=1`; no cost/supplier/warehouse/stock count in responses; category subtree + breadcrumbs, collection order, brand facets, price sorts; FTS stems, substring, SKU/MPN, literal `%`; constant query counts (listing 2 vs 8 products, page 1 vs 6 variants, nav/sitemap/category); the placing shopper gets a working order-status path; JSON-LD has no offer for UNAVAILABLE and escapes `</script>`; the browser entry imports only zod; Shopify redirects never loop; the proxy exposes shopper routes only.
- **Key tests (M7):**
  - A replayed or duplicate payment event creates shipments and emails once.
  - Tampered refund bodies → 400; over-refunds → 422.
  - A replayed Idempotency-Key returns the first refund; a reused one → 409.
  - Concurrent refunds never exceed the payment.
  - STAFF and FULFILLMENT can't refund, cancel or write codes.
  - Dashboard refund and dispute webhooks are recorded once.
  - Cancel restocks so on_hand = Σ ledger.
  - A usage-limit-1 code under two concurrent orders → one 201 and one 409.
  - Constant query counts on admin list and detail and on customer history.
  - Outbox retry, final failure and redaction.
  - Reset tokens are single-use, voided by a newer one, expire, and revoke sessions.
  - DB CHECKs for every new rule.
- **Key tests (M6):** tampered amount bodies → 400; a replayed event is a no-op; bad, foreign, stale or edited signatures → 400 with nothing recorded; 6 concurrent duplicates plus a second event id → exactly one commit; reserved, on_hand and Σ ledger agree after commit (split warehouses too); a late payment is re-held or refunded; an amount mismatch is refunded once; FULFILLMENT and customers are refused on payment routes; constant query counts on payment list and detail; DB CHECKs (SALE↔order_id, COMMITTED↔committed_at, PAID↔paid_at).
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
- **Next up:** M9 GMC feed, once the user gives the go-ahead. The dev database is behind (M5–M8 and hardening-3 migrations applied to `pgautohub_test` only); dev images need anonymous read on `derivatives/` in MinIO (storefront.md). Pre-launch: Caddy must overwrite a client-sent `X-Forwarded-For`, and the Next and API ports must not be public (the API trusts private-network proxies; no hop count to set). Keep order-status token paths out of retained access logs. Add a storefront CSP (Stripe sources).
- **Open questions:** (1) A halted sync run can never be forced through, so a genuine mass sell-out or a >50% supplier repricing needs split files or manual adjustments — decide whether an owner-only, audited acknowledgement is ever wanted. (2) v1's exit criterion ("suppliers syncing daily, zero manual spreadsheet work") needs a scheduled URL/SFTP pull, which ADR 0002 lists as v2 — needs a decision before launch.
- **Deferred (documented in orders.md, payments.md, inventory.md, hardening-1.md, catalog.md, auth.md):** line-level returns/RMA (refunds are money-only once anything has shipped); admin password reset by email; disputes are answered in the Stripe dashboard; no Resend bounce webhooks; DELIVERED is set by hand; products have no tax code; CSV only (no XLSX); CSV import can't create option types; no CSRF token (mitigated by `sameSite=lax` + JSON-only mutations; the multipart upload routes rely on `sameSite=lax` alone); the browser cookie's `Max-Age` isn't refreshed on use.
