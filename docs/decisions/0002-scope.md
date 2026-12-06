# ADR 0002 — v1 / v2 / v3 Scope

- **Status:** Accepted
- **Date:** 2026-08-05

## Guiding constraint

Solo developer. v1 is the smallest system that can **fully replace the Shopify
store**: sell the catalog, sync supplier stock safely, and keep Google Merchant
Center happy. Anything Shopify does that this store doesn't actually depend on
today is deferred. Target: ≤ 9 build modules.

## A scope insight the original spec missed

**This is a dropship business.** Both suppliers ship from their own warehouses.
Therefore v1 does **not** need carrier rate quoting or label purchase at all —
shipping cost is a pricing rule (flat/weight/threshold), and "fulfillment" means
forwarding the order to a supplier and recording their tracking number. That
deletes one of the hardest modules from v1 entirely.

## v1 — replace Shopify (build modules M1–M9)

| #   | Module                       | Scope notes                                                                                                                                                                                                                                         |
| --- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M0  | Scaffold                     | Monorepo, Docker Compose, CI basics, health check. Not counted as a module.                                                                                                                                                                         |
| M1  | Core data model              | Full commerce schema incl. supplier tables; `store_id`-ready but single-store.                                                                                                                                                                      |
| M2  | Auth, RBAC, audit            | Admin (TOTP 2FA) + customer auth; audit log. Roles can be minimal: owner + staff.                                                                                                                                                                   |
| M3  | Catalog + media              | Products/variants, CSV import/export, image pipeline (WebP/AVIF derivatives, MinIO/S3). Categories: **manual only** — no smart-collection rule engine in v1.                                                                                        |
| M4  | Inventory + supplier sync ⭐ | The flagship module. Ledger, per-location levels, mapping profiles, dry-run diff, anomaly halt, rollback. Gets the most careful build and test time.                                                                                                |
| M5  | Cart + checkout              | Quantity rules (min 4 / step 4), reservations, idempotent order creation, resumable checkout. Shipping = rule-based rates (flat/weight/price/free-threshold). Tax = **Stripe Tax** (buy, don't build — see below).                                  |
| M6  | Payments: Stripe only        | Gateway interface designed for a second provider; only Stripe implemented.                                                                                                                                                                          |
| M7  | Orders + fulfillment         | State machine, dropship-oriented flow (supplier assignment per line, tracking entry, split shipments), refunds, transactional email (Resend), tokenized order-status page. RMA: simple return + refund + restock decision, no full workflow engine. |
| M8  | Storefront + SEO             | Next.js SSR/ISR, JSON-LD, sitemap, redirects. **Search = Postgres FTS** with basic facets — good enough for 1,500 SKUs. Availability rendered from the single inventory service.                                                                    |
| M9  | GMC feed ⭐                  | Google Shopping XML + Content API. Feed and product page consume the **same availability/pricing service** — enforced by test. Pre-publish validation + diff + anomaly warnings. Google-only in v1.                                                 |

**Cross-cutting, not modules:** hardening passes every 2–3 modules; a final
pre-launch pass for security audit, observability, deploy pipeline, backups.

### Deliberate v1 simplifications (justifications)

- **Tax = Stripe Tax, not built.** US nexus logic is a compliance treadmill; as a solo operator the ~0.5% fee is cheaper than the liability. Revisit only if fees hurt.
- **Discounts: basic codes only** (percentage/fixed, usage limits, date window). No stacking engine, no BXGY — the test matrix for stacking is a project of its own.
- **No CMS/blog.** Static Next.js pages for policies/about. Blog stays wherever it is today until v2.
- **No abandoned-cart emails.** Capture the carts (cheap, in M5); the email flow is v2 via Klaviyo/Resend.
- **Search engine deferred.** Postgres FTS + trigram indexes handle 1,500 SKUs. Typo tolerance and facet speed at this scale don't justify operating Meilisearch.

## v2 — grow (after launch, driven by real friction)

| Feature                                            | Why v2 not v1                         | Why v2 not v3                               |
| -------------------------------------------------- | ------------------------------------- | ------------------------------------------- |
| Meilisearch + synonyms (wheel/rim), typo tolerance | FTS suffices at launch                | First thing customers feel as catalog grows |
| Smart collections / merchandising rules            | Manual curation works at 1,500 SKUs   | High leverage once assortment grows         |
| Advanced discounts (BXGY, stacking)                | Complexity bomb                       | Marketing will ask for it                   |
| Abandoned-cart + email/SMS flows (Klaviyo/Resend)  | Not needed to transact                | Direct revenue recovery                     |
| CMS pages + blog                                   | Not needed to transact                | SEO content engine                          |
| Facebook catalog + additional feed channels        | GMC is the critical one               | Cheap once feed infra exists                |
| Live carrier rates/labels (one carrier)            | Dropship model doesn't need it        | Needed only if self-fulfillment starts      |
| PayPal (second gateway)                            | Interface exists from M6              | Checkout conversion lift                    |
| SFTP-pull + scheduled supplier sync enhancements   | Manual upload + one schedule suffices | Reduce daily toil                           |

## v3 — platform ambitions (only if this becomes a product)

| Feature                                             | Why deferred to v3                                                                                                                                                                                                                                                                                                                                             |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Multi-store / multi-tenancy                         | Touches every query, cache key, and index. M1 documents the `store_id` retrofit path; building it before there's a second store is speculative work. **Update 2026-12-06:** the owner's further stores run as separate deployments instead ([ADR 0004](0004-multi-store-by-deployment.md)); this row stays the path if one admin across stores is ever needed. |
| Theme engine (sections/blocks, sandboxed templates) | A compiler project. React components + settings JSON until there are external merchants.                                                                                                                                                                                                                                                                       |
| Drag-and-drop page builder                          | Months of work; configurable sections cover the real need.                                                                                                                                                                                                                                                                                                     |
| Gateways 3+, carriers 2+                            | Add when a real customer asks.                                                                                                                                                                                                                                                                                                                                 |
| Loyalty, gift cards                                 | Money-adjacent liability + accounting complexity.                                                                                                                                                                                                                                                                                                              |

## Exit criterion for v1 as a whole

Shopify subscription cancelled: all traffic on the new store, both suppliers
syncing daily with zero manual spreadsheet work, GMC feed green for 30
consecutive days.
