# CLAUDE.md — Project Constitution

Custom single-store eCommerce platform replacing Shopify for an automotive
parts store (~1,500 SKUs: wheels in sets of 4 + car care; US B2C; two dropship
suppliers; per-location stock FL/TX). Solo developer (JS/TS background).

Read before any work: [docs/decisions/0001-stack.md](docs/decisions/0001-stack.md),
[docs/decisions/0002-scope.md](docs/decisions/0002-scope.md),
[docs/decisions/0004-multi-store-by-deployment.md](docs/decisions/0004-multi-store-by-deployment.md),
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

- **Last session:** Session 16 / Admin UI part 1 + product editor (2026-12-07/08), committed. See [admin-ui.md](docs/modules/admin-ui.md).
  - **Built (`apps/admin`):** Refine core + nextjs-router + react-table, shadcn-style components on Tailwind v4. Sign-in with the 2FA step; product list (search, status, sort, paging), create (option types, variant matrix, sets-of-4 rule), edit product and each variant, delete; shipping-rate list (warns when none is active), create, edit, delete. Screens and buttons follow the shared role matrix (`lib/access.ts`); the API still enforces it.
  - **Product editor (after the owner compared it with Shopify):** two-column edit page with a rich-text description (contentEditable toolbar, no dependency; the API sanitizes with `sanitize-html`, the one new API dependency), media (upload/drop, order, alt text, remove), variants table (inline SKU/price/compare-at, per-variant panel with dimensions, image and stock by location with "set on-hand" adjustments), add/delete variants, add/rename/remove options and values, type, vendor, tags, manual collections, categories, Google-style SEO preview. List shows thumbnail, available units, type, vendor. New API routes and rules in admin-ui.md; migration `product_editor` (`description_html`, `product_type`, `vendor`; still 49 tables), applied to the dev DB. New events `variant.created`/`variant.deleted`. Saving manual collections keeps smart-collection membership. Fitment (Make/Model/Year, wheel specs) and Google product category are the next module, not built.
  - **Security:** session only in the API's httpOnly cookie (`/auth/admin/me`), any 401 logs out, `?to=` redirect only same-origin, one message for a bad email or password; strict nonce CSP with no third-party sources, `X-Frame-Options: DENY`, noindex, no-store; Refine telemetry off. Forms validate with the API's zod schemas; dollars become cents via the money utils only.
  - **API:** new read-only `GET /api/v1/brands` and `GET /api/v1/categories` (`product:read`, one query each). The shared browser entry also exports `auth/permissions` and `schemas/catalog` (still zod-only).
  - **Same origin:** the admin `next.config.ts` rewrites `/api/v1/*` to `API_URL` for dev; in production the edge routes it to the API.
  - **Browser check:** signed-out paths (redirect, wrong-password message, CSP, 401s) and, signed in, the whole product editor (admin-ui.md). Shipping-rate screens not clicked through signed in. The dev DB had no admin: created `owner@pgautohub.test` (password in `.env` as `DEV_ADMIN_PASSWORD`). Another Next dev server held port 3001, so the check ran on 3002.
  - New admin dependencies are listed in admin-ui.md (TanStack Table pinned to v8 for react-table 6). No new API dependency. Don't commit `apps/admin/tsconfig.tsbuildinfo` either.
- **Previously (Local deploy dry run):** Session 15 (2026-12-06/07), commit a61b279. See "Local dry run" in [pre-launch.md](docs/modules/pre-launch.md).
  - **Ran on this PC with Docker Desktop:** the production image, store `local` (own Postgres, Redis, MinIO via `deploy/local/store.override.yml`), the Caddy edge on 8080/8443 (`deploy/local/edge.override.yml`, `*.localhost` site, local CA). `release.sh` A → B → rollback to A, `backup.sh`, `restore-check.sh`, `restore.sh`, `create-admin` in the container, and owner login through the edge all work. Run `release.sh` only from a separate clone: it checks out the ref.
  - **5 bugs fixed (guarded in `deploy-config.test.ts`):** (1) the image's storefront proxied shopper calls to `localhost:4000` (Turbo strict env dropped `API_URL`; `turbo.json` build `env`); (2) `restore.sh` accepted a dump with no store identity; (3) a relative env path broke `restore.sh` after the DB was replaced; (4) `release.sh` is now one function, parsed before it checks out (and rewrites) itself; (5) the Dockerfile installs deps from manifests first with a pnpm store cache (a slow registry failed a build).
  - New hook: `DEPLOY_COMPOSE_EXTRA` (extra compose files for the scripts; unset on a server). Not covered locally: off-site backup copy, Let's Encrypt, real Stripe/Resend, product images via `S3_PUBLIC_URL`. Image is 1.7 GB (dev deps + source).
  - Dev DB had no shipping rates (seeded before M5): added the seed's two rates by hand. A fresh production DB has none either: create them in the admin before launch.
  - **Stripe test mode verified (2026-12-07):** Payment Element under the CSP, card 4242 and 3-D Secure card 4000 0025 0000 3155 (challenge in page) both pay; the webhook (Stripe CLI forwarder) marks the order PAID once and creates its shipment. Dev setup: test keys + `STRIPE_WEBHOOK_SECRET` in `.env`, publishable key in `apps/storefront/.env.local`, CLI at `D:\Projects\pgautohub-com\tools\stripe-cli` (uses `STRIPE_API_KEY` from `.env`, no login; `stripe listen --events <the list in .env.example> --forward-to localhost:4000/api/v1/webhooks/stripe`). The Stripe account's public name is FROSTNFLAIR.COM (shown in 3-D Secure): set PG AutoHub's name/descriptor or use its own account before launch.
  - **Node 26 on this PC:** Next 15.5 can't load `next.config.ts` under Node 26's type stripping; start Next with `node --no-experimental-strip-types` (not yet in `.claude/launch.json`), or use Node 24 LTS (what the image uses).
- **Previously (Pre-launch pass):** Session 14 (2026-12-06), commit 2ba92dc. See [pre-launch.md](docs/modules/pre-launch.md).
  - **Security fixes (8, each tested):** (1) `StoreIdentityService` claims `STORE_ID` in the DB (`store_identity.store_key`), Redis (`pgah:store-id`) and bucket (`.store-id`) at boot; a deployment pointed at another store's resources refuses to start (ADR 0004 enforced, not trusted). (2) `AppLogger` (`common/logger.ts`): no debug in production (event payloads with emails were logged), JSON lines, every line redacted (keys, secrets, connection passwords, Bearer/Basic, order-status tokens, email local parts). (3) Storefront nonce CSP (`middleware.ts`, `lib/csp.ts`; Stripe js/frames/api); every page now renders per request. (4) Order-status tokens: no-referrer/no-store/noindex on `/orders/status/*`, redacted in API and Caddy logs. (5) `assertProductionConfig` at boot lists every missing/malformed production setting. (6) Final job failures emit `job.failed` → operator alert (hourly per job type); worker heartbeat; `GET /api/v1/ops/queues` (new permission `system:read`, OWNER/ADMIN). (7) `create-admin` takes the password from `ADMIN_PASSWORD`/stdin, never argv. (8) Storefront `SITE_URL`/`STRIPE_PUBLISHABLE_KEY` read at render time, so one image serves every store.
  - **Observability:** `X-Request-Id` on every response (in access and error logs), API access log (path only, token redacted), `/api/v1/health/ready` (DB + Redis), worker probes on internal `:4100`, fatal handlers, graceful SIGTERM. Error tracking = buy (Sentry), not added: owner's call.
  - **Deploy (`deploy/`):** one image per release; one compose project per store (own Postgres + Redis on an internal network, no published ports); one Caddy edge (overwrites `X-Forwarded-For`, request id, redacted 14-day logs, HSTS); `release.sh` builds once, backs up + migrates every store, then rolls out every store; `backup.sh` (nightly, off-site), `restore.sh` (refuses another store's dump), `restore-check.sh`. `deploy-config.test.ts` guards the rules. Scripts and image build not run yet: dry-run on the VPS before launch.
  - **Data:** migration `store_identity` (→ 49 tables; column `store_key`, not `store_id`). No new dependency.
- **Previously (M9):** Session 13 — GMC feed ⭐ (2026-12-06), commit dab5b76. See [gmc-feed.md](docs/modules/gmc-feed.md).
  - **Built:** RSS 2.0 XML feed built in the worker (`feeds.generate-gmc`, queue `feeds`): about a minute after `availability.changed` / catalog events (one job per one-minute window), hourly at :07, or on request. Each run validates every item, diffs against the served feed and publishes. Merchant Center fetches `GET /api/v1/feeds/gmc.xml` with HTTP Basic auth (`GMC_FEED_USERNAME`/`GMC_FEED_PASSWORD`; unset = 404). The XML and item list are in S3 under `feeds/gmc/`. Admin: `GET/POST /api/v1/feeds/gmc/runs`, `GET …/:id`, `POST …/:id/publish` (`feed:read`/`feed:publish`, already in the matrix).
  - **One truth:** items get price, status and the quantity rule only from `AvailabilityService.forVariants`. Visibility is the storefront's (ACTIVE, published, an offer). Price and URL go through the new shared `offerPrice`/`offerUrl` (`packages/shared/src/storefront/offer.ts`), which `productJsonLd` also uses. A test drives a stock and price change through the page, the JSON-LD and the feed, which agree before and after the refresh.
  - **Sets of 4 (changes M8):** wheels are advertised as the set. In the feed: `g:multipack` 4, set price, "(Set of 4)" in the title. In the JSON-LD the offer `price` is now the **set** price with `eligibleQuantity {value: 4}` (it was the unit price + `minValue` 4), so feed and markup state the same price. Needs your review.
  - **Halt:** only mass removal halts (> 25% of served items, ≥ 3) or an emptied feed. The previous feed stays served and an alert email goes out. Price swings, mass stock-outs and excluded items publish with a warning email: they match the pages, and holding them back would create the mismatch. An OWNER/ADMIN can publish a halted run on purpose (newest run only, < 1 day old, audited). A missing served item list fails the build rather than skipping the halt.
  - **Not built:** Content API — Google sunset it 2026-08-18. Merchant API push is deferred: it needs a GMC account and service account to build and test against (gmc-feed.md says how to add it). No new dependency.
  - **Data:** migration `gmc_feed_runs` (`feed_runs` + CHECKs → 48 tables), applied to `pgautohub_test` only.
- **Previously (Hardening pass 3):** Session 12 (2026-12-06), commit 4a3c532. See [hardening-3.md](docs/modules/hardening-3.md). Five findings fixed, each with a test:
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
- **Verified:** `pnpm lint` 5/5, `pnpm build` 5/5, `tsc --noEmit` for `apps/api`; **821 tests** after Admin UI part 1 + product editor (241 shared, 25 db, 411 api, 72 storefront, 72 admin), one full `pnpm test --force` run, all green. Run the admin build alone if a dev server is writing `apps/admin/.next` (they share it). Two flakes in older tests, both green when re-run: db `seed.test.ts` counts products in `pgautohub_test` while the API suite writes to it (turbo runs packages in parallel), and the products N+1 test occasionally counts a stray query from its own seeding. Tests never call Stripe: the gateway is faked at the interface, and webhook parsing uses the real SDK signature check. API suite green on repeated runs against the same test database. 1,500-row sync: analyze ≈ 1 s, apply ≈ 8 s, rollback ≈ 2 s.
- **Key tests (pre-launch):** a second store pointed at the same DB/Redis/bucket does not boot (claims idempotent, an emptied Redis is re-claimed); production refuses missing settings and lists them all without echoing secrets; no debug lines in production, every line redacted; X-Request-Id on every response, access log without query strings or tokens; readiness 503 with no error text when the DB or Redis is down or hangs; a final job failure alerts once per hour, retries don't; `/ops/queues` OWNER/ADMIN only; CSP nonce + strict-dynamic, Stripe frames/API only; order-status pages no-referrer/no-store; no store publishes a port, Caddy overwrites XFF on every upstream.
- **Key tests (M9):** feed, product page and JSON-LD agree on price, URL and availability, and change only together through the refresh job; the feed reads only `forVariants` (a source scan finds no stock, snapshot, cost or price field); drafts, archived, scheduled, unpublished and unrefreshed products are never items; no cost, supplier, warehouse or stock count in items or XML; the first feed publishes, an identical rebuild is UNCHANGED, a change publishes with its diff; a mass removal halts (the old feed stays served, an alert email goes out) until OWNER/ADMIN publishes it (STAFF refused, audited, newest run only); a missing served list fails closed; the fetch endpoint is off without credentials, 401 on wrong ones, exact XML on right ones; forged payloads and a deactivated requester are refused; constant query counts for 2 vs 8 products; XML escaping, GTIN check digits, and the anomaly thresholds.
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
  - `prisma generate` fails with EPERM while another process (a dev server, a test run) holds the query engine DLL; stop it first.
  - The API and worker claim `STORE_ID` (default "dev") in the DB, Redis and bucket at boot, so a database without the `store_identity` migration won't start: run `prisma migrate deploy` first.
- **Next up:** the product editor was clicked through signed in (admin-ui.md); shipping-rate screens still aren't. Delete the draft "QA editor test (delete me)" product from the dev DB. Admin part 2: orders/fulfilment and inventory screens. Then the same dry run on the VPS (release, backup, restore-check, rollback, plus off-site backup and Let's Encrypt) and a check of the payment step against Stripe test mode (Payment Element + 3-D Secure card) under the CSP. The owner runs more stores as separate deployments (ADR 0004); before store #2, make the hardcoded brand and a basic theme per-store config (list in ADR 0004). Before launch: decide GMC item ids (Shopify's `shopify_US_…` vs SKUs; history resets) and set GMC shipping to mirror `shipping_rates` (gmc-feed.md). Dev images need anonymous read on `derivatives/` in MinIO (storefront.md). Deploy design, edge rules and backups: [pre-launch.md](docs/modules/pre-launch.md).
- **Open questions:** (0) Merchant Center fetches the feed at most about daily, so between fetches Google sees changes only through automatic item updates. Is that enough, or should the Merchant API push be built (it needs GMC + service-account access)? (1) A halted sync run can never be forced through, so a genuine mass sell-out or a >50% supplier repricing needs split files or manual adjustments — decide whether an owner-only, audited acknowledgement is ever wanted. (2) v1's exit criterion ("suppliers syncing daily, zero manual spreadsheet work") needs a scheduled URL/SFTP pull, which ADR 0002 lists as v2 — needs a decision before launch. (3) Add Sentry for error tracking (a dependency + a DSN per store; recommended, buy not build)? (4) Per-store branding: env vars or one settings file per store? (5) Edge abuse protection for public pages (storefront reads aren't rate-limited by design): Cloudflare in front, or a Caddy rate-limit plugin?
- **Deferred (documented in orders.md, payments.md, inventory.md, hardening-1.md, catalog.md, auth.md):** line-level returns/RMA (refunds are money-only once anything has shipped); admin password reset by email; disputes are answered in the Stripe dashboard; no Resend bounce webhooks; DELIVERED is set by hand; products have no tax code; CSV only (no XLSX); CSV import can't create option types; no CSRF token (mitigated by `sameSite=lax` + JSON-only mutations; the multipart upload routes rely on `sameSite=lax` alone); the browser cookie's `Max-Age` isn't refreshed on use.
