# ADR 0004 — More stores = more deployments, not multi-tenancy

- **Status:** Accepted
- **Date:** 2026-12-06
- **Deciders:** Tayyab (owner/solo developer)

## Context

The owner wants to run several stores of their own on this platform: wheels
(PG AutoHub, the first), then e.g. clothing and pet products. Each store has its
own domain, catalog, admin accounts and payment account. Only the owner sells.
Opening the platform to outside merchants, or reusing Shopify themes and apps,
is not the goal; neither is possible. Shopify themes and apps run only against
Shopify's own platform and APIs, and Shopify's terms forbid using them elsewhere.

ADR 0002 lists multi-store / multi-tenancy as v3. data-model.md
("Adding `store_id` later") describes how to retrofit it.

## Options

- **A. One deployment per store.** The same codebase and the same release, with
  a separate database, Redis, bucket, domain and environment per store.
- **B. Multi-tenancy in one deployment.** A `store_id` on every root table, store
  resolved from the request's host, settings per store, a store switcher in the
  admin, and isolation tests in every module. Estimated at two or three modules,
  reopening M1–M9.

## Decision

**Option A.** A new store is a new deployment of the same build, configured by
its environment. Option B stays the v3 path in data-model.md, to be taken only
if running several admins becomes real toil. That would be a new ADR.

Why:

- **Isolation for free.** A bad supplier sync, a Merchant Center suspension, a
  leaked key or a bug in one store cannot reach another's data. B would need a
  cross-store leak test in every module to come close.
- **No rework.** M1–M9 and three hardening passes stay as they are, and launch
  isn't delayed.
- **Separate accounts are what the business needs anyway:** a Stripe account and
  a Merchant Center account per store, and admin logins per store.

Costs, accepted:

- Each store runs its own API, worker and storefront processes. Postgres,
  Redis and object storage can share a server, as separate databases or
  instances, never shared keyspaces.
- No admin view across stores, and no cross-store reports (export and combine).
- Every migration runs once per store. The pre-launch deploy pipeline must apply
  a release to every store in one step.

## Consequences: what must become per-store configuration

Hardcoded today (audit, 2026-12-06). All of it must come from the environment
or a per-store settings file before store #2 goes live:

| Where                                                 | Hardcoded                                                                                 |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `apps/storefront/src/lib/site.ts`                     | `SITE_NAME = 'PG AutoHub'` (titles, OG, JSON-LD)                                          |
| `apps/storefront/src/app/page.tsx`, category metadata | wheels copy ("sets of four… Florida and Texas"), "at PG AutoHub"                          |
| storefront look (logo, colours, homepage sections)    | one design; needs a per-store theme setting (logo, colours, sections), not a theme engine |
| `apps/storefront/src/lib/legacy-redirects.ts`         | the wheels store's Shopify URLs; per store or empty                                       |
| `apps/api/src/email/email-templates.ts`               | `STORE_NAME = 'PG Auto Hub'`                                                              |
| `apps/api/src/auth/admin-auth.service.ts`             | TOTP issuer `'PG AutoHub'` (authenticator apps would show two identical entries)          |
| `apps/admin/src/lib/admin.ts`, `app/page.tsx`         | `'PG AutoHub Admin'`                                                                      |
| `apps/api/src/feeds/feed-config.ts`                   | already `STORE_NAME` (default PG AutoHub)                                                 |

Already per-deployment through the environment: `DATABASE_URL`, `REDIS_URL`,
`S3_BUCKET` / `S3_PUBLIC_URL`, `STOREFRONT_URL` / `NEXT_PUBLIC_SITE_URL`,
Stripe keys, `RESEND_API_KEY` / `EMAIL_FROM`, `STORE_ALERT_EMAIL`,
`ORDER_LINK_SECRET`, `GMC_FEED_*`, `TAX_PROVIDER`. Cookie names (`pgah_*`) are
safe because cookies are per host.

Rules for the deploy setup (pre-launch pass):

- **Never share a Redis keyspace between stores.** BullMQ queue names are the
  same in every deployment, so a shared keyspace would let one store's worker
  run another store's jobs. Use a separate Redis or database index per store.
- One Postgres database and one bucket (or prefix-isolated bucket) per store.
- Distinct `ORDER_LINK_SECRET` per store.
- Each store needs its own Caddy site block for its domains.

What each new category needs in the product itself is decided when that store
is planned. For example, clothing will lean on returns and exchanges, which
orders.md defers.
