# M8 — Storefront + SEO

Status: complete, not committed. Scope per [ADR 0002](../decisions/0002-scope.md):
Next.js SSR/ISR, JSON-LD, sitemap, redirects, Postgres FTS search with basic
facets, availability rendered from the single inventory service.

The Next.js storefront in `apps/storefront` (catalog, search, cart, checkout
with the Stripe Payment Element, order status, account pages) and the public
read API behind it in `apps/api/src/storefront`. The storefront has no
business logic: every price, status, quantity rule and total comes from the
API, and the API reads status and price only from `AvailabilityService`.

## Shape

| Concern                              | Where                                                           | Note                                                             |
| ------------------------------------ | --------------------------------------------------------------- | ---------------------------------------------------------------- |
| Public read API                      | `apps/api/src/storefront/storefront.service.ts`                 | listings, search, product, category, collection, nav, sitemap    |
| Image derivatives → `<picture>` data | `apps/api/src/storefront/storefront-images.ts`                  | derivatives only; an asset still processing has no image         |
| Query + response contracts           | `packages/shared/src/schemas/storefront.ts`                     | zod; the API tests and the storefront both parse with them       |
| JSON-LD (Product/Offer, Breadcrumbs) | `packages/shared/src/storefront/structured-data.ts`             | pure functions of the API payload; `<` escaped                   |
| Browser-safe shared entry            | `packages/shared/src/browser.ts` (`…/shared/browser`)           | the main entry pulls in argon2; a test keeps this entry zod-only |
| Search index                         | migration `20261206150000_storefront_search`                    | `pg_trgm` + GIN trigram index on `products.title`                |
| API proxy allowlist                  | `apps/storefront/src/lib/proxy.ts`, `next.config.ts`            | shopper routes only, same origin                                 |
| Shopify redirects                    | `apps/storefront/src/lib/legacy-redirects.ts`                   | data used by `next.config.ts`, unit-tested                       |
| Server reads                         | `apps/storefront/src/lib/api.ts`                                | `API_URL`, parsed with the shared schemas                        |
| Browser calls + error wording        | `apps/storefront/src/lib/client-api.ts`                         | every documented error `code` has shopper wording                |
| Stripe.js loader                     | `apps/storefront/src/lib/stripe-js.ts`                          | script tag from js.stripe.com + minimal types; no npm package    |
| SEO metadata, canonical, sitemap     | `apps/storefront/src/lib/seo.ts`, `sitemap.ts`, `app/robots.ts` |                                                                  |

No new table (47). One new index and the `pg_trgm` extension. No new external
dependency: the storefront gained `@pgautohub/shared` (workspace) and `zod`
(already used by every other package).

## Endpoints (API)

All public, no session, `GET` only, under `/api/v1/storefront`.

| Route                | Returns                                                                        |
| -------------------- | ------------------------------------------------------------------------------ |
| `/products`          | `{items, total, page, perPage, facets: {brands}}` — cards                      |
| `/products/:slug`    | product page payload: variants with status/price, options, images, breadcrumbs |
| `/categories/:slug`  | category, root-to-leaf breadcrumbs, children                                   |
| `/collections/:slug` | collection title/description/meta                                              |
| `/nav`               | top categories with children, collections                                      |
| `/sitemap`           | handle + `updatedAt` of every visible product, category, collection            |

`/products` query (`storefrontProductsQuerySchema`, strict): `q` (≤ 100),
`category`, `collection`, `brand` (handles), `inStock=1`, `sort`
(`featured | newest | price-asc | price-desc | title | relevance`), `page`
(≤ 1000), `perPage` (≤ 48). An unknown parameter is a 400.

Changed: the checkout view gained `orderStatusPath` (once the order is
placed) and the place-order response's `order` gained `statusPath`. Both go
only to the shopper who owns the checkout, who also receives the link by
email; the payment step uses it as Stripe's `return_url`.

## What is visible

- **A product page** needs `status = ACTIVE` and `published_at` in the past.
  Anything else is 404 (drafts, archived, scheduled, never published).
- **Listings, search and facets** additionally need at least one variant with
  an offer — a refreshed `variant_availability` row that isn't
  `UNAVAILABLE`. A product created or activated since the last refresh is
  missing from listings for a minute rather than shown without a price.
- **An `UNAVAILABLE` variant** has `priceMinor: null` on the page and no
  JSON-LD offer. Never $0.
- **The sitemap** lists every visible product.

Never returned: cost, margin, supplier, warehouse, stock counts. A test
checks the raw response text for them.

## The one-truth rule on the storefront

architecture.md: the product page, the feed and the cart read price and
availability from `AvailabilityService` and nothing else.

- Cards and product pages get status and price from
  `AvailabilityService.forVariants` — the call cart pricing makes and the
  M9 feed will make.
- The listing query also reads `variant_availability` (the same stored row),
  but only to filter ("has an offer", `inStock`) and sort by price. What is
  displayed is still the service's answer.
- The quantity rule shown on the page (and offered by the quantity picker,
  `quantityChoices`) is read from the snapshot too, so the page offers what
  the cart accepts.
- JSON-LD is built from the same payload as the buy box
  (`productJsonLd`), mapping status with `schemaOrgAvailability`; M9 maps the
  same status with `gmcAvailability`.
- **Product pages are rendered per request with no data cache**
  (`dynamic = 'force-dynamic'`, `cache: 'no-store'`, and the API sends
  `Cache-Control: no-store`). ISR would let a page say "in stock" for up to
  its revalidate window after the snapshot (and the feed) said otherwise —
  the landing-page mismatch Merchant Center suspended the store for. At
  ~1,500 products the per-request cost is a dozen indexed queries.
- Listing pages cache their API data for 60 s, nav and collection metadata
  for 300 s. A stale "in stock" badge on a card is harmless: the cart and
  checkout re-check against the snapshot and the row locks.

## Search

ADR 0002: Postgres FTS + trigram, no search engine in v1. A product matches
`q` when any of these holds:

1. full-text: `to_tsvector('english', title || ' ' || description)` against
   `websearch_to_tsquery` (stemmed: "waxes" finds "wax"; quote/minus syntax
   never errors);
2. substring: `title ILIKE '%q%'` (`%` and `_` in `q` are literal), served by
   the trigram index;
3. typo-tolerant word similarity: `q <% title` (trigram index);
4. exact SKU or MPN, case-insensitive.

`relevance` (the default when `q` is set) is `ts_rank + similarity(title)`.
The tsvector is computed at query time instead of a stored generated column:
Prisma's schema can't describe a generated column (every `migrate dev` would
want to drop it), and at this size the scan costs a few milliseconds. Revisit
with Meilisearch (v2) or a stored column if the catalog grows tenfold.

**Facets:** brand counts over the current results ignoring the brand filter
itself, so a shopper can switch brands. `inStock=1` applies to the counts.

## Pages (storefront)

| Path                                                                                                                                                                   | Rendering                              | Indexed       |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- | ------------- |
| `/`                                                                                                                                                                    | per request, data cached 5 min         | yes           |
| `/categories/:slug`                                                                                                                                                    | per request, data cached 60 s          | yes           |
| `/collections/:slug`                                                                                                                                                   | same; falls back to a category         | yes           |
| `/products/:slug`                                                                                                                                                      | per request, **no cache**              | yes           |
| `/search?q=`                                                                                                                                                           | per request                            | no (followed) |
| `/cart`, `/checkout`                                                                                                                                                   | client                                 | no            |
| `/orders/status/:id/:token`                                                                                                                                            | client, `Referrer-Policy: no-referrer` | no            |
| `/account`, `/account/orders/:id`, `/account/login`, `/account/register`, `/account/forgot-password`, `/account/reset-password#token=`, `/account/verify-email#token=` | client                                 | no            |
| `/sitemap.xml`, `/robots.txt`                                                                                                                                          | per request, cached 1 h                | —             |

Home and the sitemap are dynamic so `next build` never needs a running API.

**Listings** (category, collection, search) share one component: sort, brand
and in-stock filters are a plain GET form (works without JavaScript), and
pagination uses `rel=prev/next` links.

**Product page:** gallery (`<picture>` with AVIF/WebP `srcset`; Next's image
optimizer would only re-encode derivatives that already exist), variant
chips (`?variant=` is kept in the URL without a navigation; the canonical
drops it), price, compare-at price, "Sold in sets of 4" plus the set price
(via the shared `multiply`), stock status, quantity picker, add to cart.

**Cart:** lines with snapshot prices, "price changed" notices, per-line
problems, quantity pickers limited to valid quantities, subtotal from the API.

**Checkout** (`app/checkout/checkout-client.tsx`):

1. `POST /checkouts` starts or resumes (a completed checkout resumes at the
   payment step via `orderStatusPath`).
2. Email and US address (validated in the browser with the shared
   `usAddressSchema`, then by the API), optional separate billing address.
3. Shipping options from the API, discount code apply/remove, totals, tax
   errors, `belowMinimum`, hold expiry.
4. "Place order and pay": `POST /checkouts/:id/orders` with the shown total
   as `expectedTotalMinor` and an `Idempotency-Key` kept in sessionStorage per
   checkout (a retry or double click gets the same order). On
   `TOTAL_CHANGED`, `CART_CHANGED` or `CHECKOUT_COMPLETED` the page re-reads
   the checkout and shows the current state.
5. `POST /checkouts/:id/payment` (empty body) → client secret → Stripe
   Payment Element → `confirmPayment` with `return_url` = the order-status
   page.

**Order status:** shows the order as the API knows it. After Stripe's
redirect it says "confirming" and re-reads every 3 s (up to a minute) until
the webhook marks the order `PAID` — the redirect itself never marks
anything paid. Stripe's `payment_intent_client_secret` is removed from the
address bar on arrival.

**Account:** sign in / register (session cookie set by the API), order
history and detail, sign out, resend verification. Reset and verify read the
token from the URL fragment (never sent to a server, so not in logs or
`Referer`), then remove it from the address bar. Verification runs once (a
ref guards React's development double-invoke, which would spend the
single-use token twice).

## Same-origin API proxy

The browser calls `/api/v1/...` on the storefront's own origin; Next rewrites
the allowlisted prefixes to `API_URL`:

`carts/current`, `checkouts`, `auth/customer`, `account`, `order-status`,
`storefront`.

So the `pgah_cart` and `pgah_customer` cookies are first-party and
`sameSite=lax` keeps working, there is no CORS preflight, and admin,
webhook and inventory routes are not reachable through the storefront at all
(a test lists them). Server components call `API_URL` directly.

**Rate limits behind the proxy** (corrected in hardening pass 3). Next's
rewrite proxy does _not_ add an `X-Forwarded-For` entry: it forwards the
browser's headers untouched. So the client address the API sees comes from
the edge. The API trusts `X-Forwarded-For` only from private-network peers
(`TRUST_PROXY`, default `loopback, linklocal, uniquelocal`) and walks it
from the right, so Caddy → Next → API and Caddy → API both resolve to the
address Caddy wrote. Two conditions for production: Caddy must overwrite a
client-sent `X-Forwarded-For` (its default when `trusted_proxies` is unset),
and neither the Next nor the API port may be reachable from the internet. In
local development every storefront request reaches the API from the Next
process, so all shoppers share one bucket. See
[hardening-3.md](hardening-3.md).

**Catalog reads are not rate-limited per IP.** They are rendered by the
storefront server, so every shopper would share its address and one bucket.
Protection is the reverse proxy and the bounded queries.

## SEO

- `buildMetadata`: title (`Page | PG AutoHub`), description (meta fields, else
  description cut at 160 characters on a word), canonical, Open Graph, robots.
- **Canonicals:** products `/products/:slug` (no `?variant=`); listings keep
  only `?page=N` for page 2+ (sort and filters would be duplicates).
- **JSON-LD:** `Product` with `brand`, `image`, identifiers, and one `Offer`
  per purchasable variant (`price` as a decimal string from integer cents via
  `toDecimalString`, `priceCurrency`, `availability`, `itemCondition`). For
  wheels the offer is the set: `price` is the set price and `eligibleQuantity`
  is `{value: 4}` — changed in M9 so the JSON-LD and the GMC feed advertise the
  same price through the shared `offerPrice` ([gmc-feed.md](gmc-feed.md)).
  `BreadcrumbList` from the same list as the visible breadcrumbs.
- **sitemap.xml** from `/storefront/sitemap`; **robots.txt** disallows
  `/api/`, `/cart`, `/checkout`, `/account`, `/orders/`, `/search`.
- **Headers:** `X-Content-Type-Options`, `Referrer-Policy`, `X-Frame-Options:
DENY`, `Permissions-Policy`; `X-Powered-By` off.

## Shopify redirects

Products and collections keep Shopify's URL shapes and handles, so most
indexed URLs resolve with no redirect. Permanent redirects
(`legacy-redirects.ts`):

| Old                                                                     | New                                        |
| ----------------------------------------------------------------------- | ------------------------------------------ |
| `/collections/:c/products/:p`                                           | `/products/:p`                             |
| `/collections/all`                                                      | `/search`                                  |
| `/collections/vendors?q=X`, `/types?q=X`                                | `/search?q=X`                              |
| `/products/:p.json` / `.js` / `.oembed` / `.xml`                        | `/products/:p`                             |
| `/account/addresses`                                                    | `/account`                                 |
| `/cart/…` (permalinks)                                                  | `/cart`                                    |
| `/collections/:handle` with no collection but a category of that handle | `/categories/:handle` (308, from the page) |

## Environment

| Variable                             | App        | Purpose                                                                            |
| ------------------------------------ | ---------- | ---------------------------------------------------------------------------------- |
| `API_URL`                            | storefront | where server reads and the proxy go (default `http://localhost:4000`)              |
| `NEXT_PUBLIC_SITE_URL`               | storefront | public origin for canonicals, JSON-LD, sitemap — **must be the production origin** |
| `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` | storefront | `pk_test_…`/`pk_live_…`; baked in at build time                                    |
| `STOREFRONT_URL`                     | api        | already existed (email links, CORS)                                                |
| `S3_PUBLIC_URL`                      | api        | already existed; derivative URLs shoppers load                                     |

## Properties, and the test that holds each one

API: `apps/api/src/storefront/storefront.test.ts`. Shared:
`packages/shared/src/storefront/storefront.test.ts`. Storefront:
`apps/storefront/src/lib/*.test.ts`.

| Property                                                                                    | Test                                       |
| ------------------------------------------------------------------------------------------- | ------------------------------------------ |
| Only ACTIVE + published products in listings, pages and the sitemap                         | `visibility`                               |
| A never-refreshed product isn't listed and its page shows no price                          | `visibility`                               |
| Card and page show the snapshot price until a refresh, then the new one                     | `one truth`                                |
| Stock reaches the page only through the snapshot; sold out drops out of `inStock=1`         | `one truth`                                |
| Three wheels left = out of stock; 4/4 rule on the page                                      | `one truth`                                |
| No cost, supplier, warehouse or stock count in responses                                    | `nothing internal leaks`                   |
| Category subtree, breadcrumbs, children, nav                                                | `categories, collections, brands, sorting` |
| Collection curated order; brand filter and facets; price sorts; price ranges; paging        | same                                       |
| FTS (stemmed), substring, SKU, MPN; `%` literal; malformed websearch syntax never errors    | `search`                                   |
| Bad query params / handles → 400; unknown handle → 404                                      | `boundary validation`                      |
| Derivatives only, mid-size WebP as `src`, processing assets skipped                         | `images`                                   |
| **No N+1**: listing 2 vs 8 products, page 1 vs 6 variants, nav/sitemap/category fixed       | `query counts (no N+1)`                    |
| Placing shopper gets a working order-status path; others can't read it                      | `order-status path for the payment return` |
| JSON-LD offers: snapshot price as decimal, availability, no offer when UNAVAILABLE, min qty | shared `productJsonLd`                     |
| JSON-LD can't break out of `<script>`                                                       | shared `serializeJsonLd`                   |
| Browser entry imports nothing but zod                                                       | shared `browser entry point`               |
| Quantity picker offers only valid quantities                                                | shared `quantityChoices`                   |
| Shopify redirects, and no loop on unchanged paths                                           | `legacy-redirects.test.ts`                 |
| Proxy exposes shopper routes only                                                           | `proxy.test.ts`                            |
| Canonicals, noindex, listing canonical keeps only `page`                                    | `seo.test.ts`                              |
| Junk listing params are dropped, not errors                                                 | `listing-params.test.ts`                   |
| Same idempotency key per checkout; address validated with the API's schema; fragment tokens | `checkout-helpers.test.ts`                 |
| Error codes → shopper wording; network failure and non-JSON bodies handled                  | `client-api.test.ts`                       |

The storefront has no component-rendering tests: that would need jsdom and a
testing library (two new dependencies). Logic lives in the tested `lib/`
modules; `next build` type-checks the pages.

## Manual verification

```bash
docker compose up -d
pnpm --filter @pgautohub/db exec prisma migrate deploy   # dev DB is behind: M5–M8 were applied to pgautohub_test only
pnpm --filter @pgautohub/db seed                         # resets dev data
pnpm build
node apps/api/dist/main.js        # :4000
node apps/api/dist/worker.js      # refreshes availability
pnpm --filter @pgautohub/storefront start   # :3000
```

Images: MinIO keeps the bucket private, so derivative URLs 403 in
development until anonymous read is allowed on `derivatives/` (MinIO console
→ bucket → Anonymous → `derivatives/` read-only). In production the CDN in
front of S3 serves them.

Payments: set `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=pk_test_…` (and the API's
Stripe test keys), use card `4242 4242 4242 4242`, and run `stripe listen
--forward-to localhost:4000/api/v1/webhooks/stripe` so the order turns PAID.

## Known gaps, deliberately deferred

- **Shopify's URL-redirect admin entries** (one-off redirects the merchant
  created) aren't migrated. If there are many, add a `redirects` table with
  admin CRUD; if few, append them to `legacy-redirects.ts`.
- **No CMS/policy pages** (`/pages/*`): ADR 0002 says static Next.js pages;
  their content isn't written yet.
- **No Content-Security-Policy** on the storefront yet; Stripe needs
  `js.stripe.com` script/frame sources. Pre-launch pass.
- **Cart lines don't link to their product** (the cart view has no handle).
- **On-demand revalidation** of listing pages after `availability.changed`
  isn't wired; listings are at most 60 s stale and product pages not at all.
- **Dev images need a manual MinIO policy** (above).
- **`migrate diff` drift**: `media_assets.updated_at` / `media_derivatives.updated_at`
  have a database default the schema doesn't declare (predates M8).
