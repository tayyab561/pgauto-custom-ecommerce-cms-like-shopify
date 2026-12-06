# M9 — Google Merchant Center feed ⭐

Status: complete, not committed. Scope per [ADR 0002](../decisions/0002-scope.md):
"Google Shopping XML + Content API. Feed and product page consume the same
availability/pricing service — enforced by test. Pre-publish validation + diff

- anomaly warnings. Google-only in v1."

This module builds the XML feed, validates it before it is published, diffs it
against the feed Google is being served, halts on a mass removal, and serves
the published file to Merchant Center's scheduled fetch. **The Content API part
is not built, on purpose.** Google shut the Content API for Shopping down
(sunset 18 August 2026; requests fail intermittently from 1 September 2026; full
shutdown early 2027). Its successor, the Merchant API, is discussed under
[Not built](#not-built-merchant-api-push).

## Shape

| Concern                                   | Where                                     | Note                                                                   |
| ----------------------------------------- | ----------------------------------------- | ---------------------------------------------------------------------- |
| Item, validation, XML, diff, anomalies    | `packages/shared/src/feed/gmc.ts`         | pure functions; `gmcItemSchema` (zod) for stored item lists            |
| Advertised price and URL (feed + JSON-LD) | `packages/shared/src/storefront/offer.ts` | `offerPrice`, `offerPackSize`, `offerUrl`, shared with `productJsonLd` |
| Admin route schemas, stored report shape  | `packages/shared/src/schemas/feeds.ts`    | strict zod                                                             |
| Job payload                               | `packages/shared/src/jobs.ts`             | `feeds.generate-gmc` on queue `feeds`: `{trigger, actorId}`            |
| Build, publish, halt, acknowledge, serve  | `apps/api/src/feeds/gmc-feed.service.ts`  | price and status only via `AvailabilityService.forVariants`            |
| Change → queued build                     | `apps/api/src/feeds/gmc-feed.listener.ts` | one job per one-minute window                                          |
| Admin routes, fetch endpoint              | `apps/api/src/feeds/feeds.controller.ts`  |                                                                        |
| Settings, Basic auth check                | `apps/api/src/feeds/feed-config.ts`       | constant-time comparison                                               |
| Halt and warning emails                   | `apps/api/src/email/email.service.ts`     | `STORE_ALERT_EMAIL`, at most one per kind of problem per day           |
| Runs table                                | migration `20261206210000_gmc_feed_runs`  | `feed_runs` + CHECKs (48 tables)                                       |

There is no new external dependency. The XML is written by hand: it is a dozen
elements, and escaping five characters plus dropping the code points XML 1.0
forbids is all a serializer would add. Files go to the existing S3/MinIO bucket
under `feeds/gmc/`.

## Endpoints

| Method | Route                                | Permission                | Notes                                                                                                                                       |
| ------ | ------------------------------------ | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/v1/feeds/gmc.xml`              | HTTP Basic (`GMC_FEED_*`) | The served feed's stored XML. 404 when no credentials are configured or nothing has been published yet. Limit: 60 requests per IP per hour. |
| GET    | `/api/v1/feeds/gmc/runs`             | `feed:read`               | `page`, `perPage` (≤ 100), `status`. Unknown params → 400. `servedRunId` + `served` flag.                                                   |
| GET    | `/api/v1/feeds/gmc/runs/:id`         | `feed:read`               | With the report: issues, diff samples, anomalies.                                                                                           |
| POST   | `/api/v1/feeds/gmc/runs`             | `feed:publish`            | 202 `{queued: true}`. The worker builds the feed and publishes it unless a removal halts it.                                                |
| POST   | `/api/v1/feeds/gmc/runs/:id/publish` | `feed:publish`            | Publishes a HALTED run on purpose. 409 if the run isn't halted, isn't the newest, is over a day old, or its files are gone.                 |

Roles (unchanged matrix, ADR 0003): OWNER and ADMIN hold `feed:read` and
`feed:publish`; STAFF holds `feed:read`; FULFILLMENT holds neither. Every service
method checks the permission itself, so the worker is held to the same rule.
Storage keys are never returned.

## What an item is

One item per **variant with an offer**: the product is `ACTIVE`, `published_at`
is in the past, and the variant's availability snapshot isn't `UNAVAILABLE`.
These are the storefront's visibility rules. A product created since the last
refresh has no snapshot, so it has no item, the same way it has no price on its
page. Drafts, archived, scheduled and never-published products have no item.

| Attribute                             | From                                                                            |
| ------------------------------------- | ------------------------------------------------------------------------------- |
| `id`                                  | variant SKU (≤ 50 characters, else the item is excluded)                        |
| `item_group_id`                       | product id, only when the product has more than one variant                     |
| `title`                               | product title + `- <option values>` for variants + `(Set of 4)` for sets        |
| `description`                         | product description, HTML stripped (falls back to the title, with a warning)    |
| `link`                                | `offerUrl`: `/products/:slug`, plus `?variant=` when there are several          |
| `image_link`, `additional_image_link` | largest WebP derivative of the variant's images, then the product's shared ones |
| `availability`                        | `gmcAvailability(snapshot.status)`                                              |
| `price`                               | `offerPrice(snapshot)`: decimal via `toDecimalString`, e.g. `1000.00 USD`       |
| `multipack`                           | the set size when it is above 1                                                 |
| `brand`, `gtin`, `mpn`                | catalog. A GTIN failing its GS1 check digit is dropped, with a warning          |
| `identifier_exists`                   | `no` when there is no GTIN and not both brand and MPN                           |
| `condition`                           | `new`                                                                           |
| `product_type`                        | deepest category trail, `Wheels > Alloy` (same rule as the breadcrumbs)         |

Items are built from an explicit allowlist. Cost, supplier, warehouse and stock
counts are never read by the feed module, so they can't be written to the feed.
A test checks this (see below).

**Errors exclude the item** and are listed in the run's issues: no ready image,
a link or image that isn't http(s) (https only when `NODE_ENV=production`), a
zero price, a currency other than USD, an empty title, or an id over 50
characters. **Warnings are fixed and reported:** title or description
truncated, description missing, no brand, invalid GTIN, no identifiers.

## Sets of 4: how the feed expresses them

**Decision.** A wheel is advertised as the set the cart actually sells. The
feed item is a merchant-defined multipack (`g:multipack` 4) priced at the set
price (unit × 4). The title says "(Set of 4)".

The reason is that the cart can't sell one wheel. A $250 item that you can only
buy as a $1,000 order is a price Google's crawler will never find in a checkout,
which is grounds for a price-mismatch disapproval. The product page already
shows "Set of 4: $1,000.00" in the buy box.

**This changed M8's JSON-LD so the two agree.** The offer `price` is now the set
price, and `eligibleQuantity` is `{value: 4, unitCode: C62}` ("this price buys
4"). Before, M8 used the unit price with `eligibleQuantity.minValue` 4.
Otherwise the feed would have said $1,000 while the page markup said $250, which
breaks the one-truth rule. Both now go through `offerPrice`/`offerUrl` in
`packages/shared/src/storefront/offer.ts`, so they cannot drift apart again.
Single-unit products (car care) are unchanged: unit price, no multipack, no
`eligibleQuantity`.

## The one-truth rule in the feed

- Price, availability and the quantity rule come from
  `AvailabilityService.forVariants`, the call the product page makes. The feed
  module reads no stock level, snapshot table, variant price or cost. A test
  scans its source for those names.
- The page's JSON-LD and the feed render the same snapshot through the same
  helpers. Between a stock or price change and the refresh job, **both** still
  show the old value, and after the refresh both show the new one. The API test
  shows this end to end, through `GET /storefront/products/:slug` → `productJsonLd`
  and the feed build.
- The served feed lags the page by however long the rebuild takes (about one to
  two minutes after `availability.changed`), plus however long until Google next
  fetches it. That fetch interval is the real gap; see the open question below.

## Generation: build → validate → diff → publish or halt

```
availability.changed / product.* / variant.updated / media.derivatives_ready
   └─► GmcFeedListener: one delayed job per one-minute window ─┐
hourly schedule (:07) ───────────────────────────────────────────┼─► feeds.generate-gmc (worker)
POST /feeds/gmc/runs (feed:publish) ─────────────────────────────┘
      collect → validate (per item) → read the served run's item list → diff → anomalies
        ├─ no change            → UNCHANGED run (no files)
        ├─ halt anomaly         → HALTED run (files kept for review); previous feed stays served; alert email
        └─ otherwise            → PUBLISHED run (files written, audited); becomes the served feed
```

- **Served feed** = the `PUBLISHED` run with the latest `published_at`. Its XML
  (`storage_key`) is what `GET /feeds/gmc.xml` returns. Its item list
  (`items_key`, JSON parsed with `gmcItemListSchema` on read) is what the next
  build is diffed against.
- **Lock.** The final write runs under a Postgres advisory lock and first checks
  that the served run is still the one the build was compared with. If another
  publish got in between, the build throws and the queue's retry rebuilds.
- **Fails closed.** If the served run's item list can't be read, the build
  fails (`FAILED` run, alert in the log, job retried). It never treats "no
  previous list" as an empty feed, which would turn off the removal halt.
- **Change jobs** share a job id per one-minute window (`gmc-feed-change-<n>`)
  and run 5 s after the window closes, after the availability refresh. A burst
  of 1,500 events is one build. A change that arrives while a build runs falls
  into the next window, so it is never dropped.
- **Pruning.** After each publish, files of runs older than 30 days are
  deleted. The served run's files never are. Rows are kept.
- **Events:** `feed.generated` (every run), `feed.published` (`acknowledged`
  true for a manual publish), `feed.halted`, `feed.warned`. **Audit:**
  `feed.published` / `feed.halted` for every built run, and `feed.acknowledged`
  for a manual publish, written in the run's transaction.

### Anomalies: only removal halts

| Kind                | Severity | When                                                        |
| ------------------- | -------- | ----------------------------------------------------------- |
| `mass_removal`      | halt     | > 25% of the served items would disappear (and ≥ 3)         |
| `emptied`           | halt     | the new feed is empty and the served one isn't              |
| `mass_out_of_stock` | warn     | > 30% of items in both feeds go in → out of stock (and ≥ 5) |
| `price_swings`      | warn     | > 10% of items in both feeds move ≥ 50% in price (and ≥ 3)  |
| `items_excluded`    | warn     | any offered variant left out because of an error            |

The limits are constants, as with supplier sync. The first feed never halts.

**Why price and availability never halt.** They are what the product pages
already say, because both read the same snapshot. Holding them back would make
the served feed disagree with the landing pages, which is exactly the mismatch
that got the store suspended. A wrong price is a catalog problem: halting the
feed wouldn't fix the page. So they warn by email and publish.

**Why removal halts.** A mass removal is the signature of a bug or a bad restore
(empty snapshot table, broken visibility, wrong database). Delisting is also the
one change that is slow to undo in Merchant Center: items go back through review
and lose their history.

**Publishing a halted run on purpose** (`POST …/:id/publish`, `feed:publish`).
This differs deliberately from supplier sync, where a halted run can never be
applied. A real large delisting, such as discontinuing a brand, has no
split-file workaround here. The feed is also derived data: the next build
recomputes it from the catalog either way. The guard rails:

- only the newest run;
- built within the last day;
- audited with the overridden anomalies;
- OWNER or ADMIN only.

**While a feed is halted,** Google keeps the old feed's prices and availability
for the items that remain. Merchant Center's automatic item updates (on by
default) correct price and availability from our JSON-LD, which always matches
the page. Treat a halt email as same-day work anyway.

## Merchant Center setup (owner, at launch)

1. **Feed:** add a primary feed with a scheduled fetch of
   `https://<api host>/api/v1/feeds/gmc.xml`, using the `GMC_FEED_USERNAME` /
   `GMC_FEED_PASSWORD` pair. Use target country US, language English, and the
   most frequent fetch Merchant Center offers.
2. **Shipping and tax are account settings, not feed attributes.** Shipping must
   mirror the rule-based rates in `shipping_rates` (flat / price / weight, free
   threshold). A difference there is another mismatch. In the US, tax is set in
   Merchant Center's tax settings.
3. **Item ids change from Shopify's.** Shopify's Google channel used ids like
   `shopify_US_<product>_<variant>`. This feed uses the SKU. Merchant Center will
   see every item as new: items are re-reviewed, and history and Shopping
   campaign performance per item restart. If that matters, map the old ids in
   (a `legacy_gmc_id` per variant, imported from Shopify's export) before the
   switch. **Decide before launch.**
4. Keep **automatic item updates** for price and availability switched on.

## Not built: Merchant API push

ADR 0002 says "XML + Content API". The Content API no longer exists in any
usable form. The Merchant API (`merchantapi.googleapis.com`) is its successor.
Pushing changed items through it is the only way to get Google intraday
availability updates without waiting for a fetch. Reasons it isn't in this
module:

- It needs a Merchant Center account, a Google Cloud project and a service
  account to build against. Without them, the client would be code that has
  never talked to Google: a request shape guessed from documentation, with
  "tests" that only prove it matches our own guess. CLAUDE.md: untested code
  is not done.
- The parts that would feed it are built and tested. Every run stores the item
  list and the diff (added, removed, changed with fields), which is exactly the
  set of `productInputs` inserts and deletes a push would send.

**If it is wanted:** add a `MerchantGateway` interface (like `PaymentGateway`),
a Merchant API implementation (service-account JWT signed with `node:crypto`,
`fetch`, no SDK), and a `feeds.push-gmc` job after each publish that sends the
diff. Fake it at the interface in tests, as Stripe is. That is roughly a module's
worth of work.

## Environment

| Variable            | Purpose                                                                                                                                      |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `GMC_FEED_USERNAME` | Basic auth user for Merchant Center's fetch                                                                                                  |
| `GMC_FEED_PASSWORD` | Basic auth password, 16+ characters. Unset or shorter = fetch endpoint off (404)                                                             |
| `STOREFRONT_URL`    | already existed. Feed links use it, so it **must equal** the storefront's `NEXT_PUBLIC_SITE_URL` (the canonical origin), https in production |
| `STORE_NAME`        | channel title, default `PG AutoHub`                                                                                                          |
| `STORE_ALERT_EMAIL` | already existed; halt and warning emails go here                                                                                             |

Basic auth instead of a token in the URL: access logs record paths, not
`Authorization` headers.

## Properties, and the test that holds each one

API: `apps/api/src/feeds/gmc-feed.test.ts`. Shared:
`packages/shared/src/feed/gmc.test.ts`, `storefront/storefront.test.ts`.

| Property                                                                                                                                               | Test                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| **Feed, page and JSON-LD agree** on price, URL and availability, and change only together, through the refresh job (stock below a set, a price change) | API `one truth` › agrees with the page and JSON-LD…  |
| Price and status are read only through `AvailabilityService.forVariants`; the feed source names no stock, snapshot, cost or price field                | API `one truth` › reads price and availability only… |
| For every status, feed item and JSON-LD offer match (or neither exists)                                                                                | shared `feed and JSON-LD agree`                      |
| Only ACTIVE + published-in-the-past + refreshed products are items                                                                                     | API `visibility`                                     |
| A product without a ready image is excluded and reported                                                                                               | API `visibility`, shared `buildGmcItem`              |
| **No cost, supplier, warehouse or stock count** in items or XML                                                                                        | API `nothing internal leaks`, shared allowlist test  |
| Sets of 4: multipack, set price, "(Set of 4)"; single items unchanged                                                                                  | shared `buildGmcItem`                                |
| Validation errors exclude, warnings fix up (truncation, GTIN check digit, identifier_exists)                                                           | shared `buildGmcItem`, `isValidGtin`                 |
| XML escapes markup, drops illegal characters, is deterministic                                                                                         | shared `renderGmcXml`                                |
| Diff: added, removed, changed fields, stock-outs, price swings                                                                                         | shared `diffGmcItems`                                |
| **Anomaly halt** on mass removal / emptied; warnings never halt; first feed never halts                                                                | shared `detectFeedAnomalies`, API `generation`       |
| First feed publishes, an identical rebuild is UNCHANGED, a change publishes with its diff, all audited                                                 | API `generation`                                     |
| A halted run leaves the previous feed served and emails the operator                                                                                   | API `generation` › halts a mass removal…             |
| A halted run is published only by `feed:publish` (STAFF refused at HTTP and service), audited, once, newest only                                       | API `generation`                                     |
| A missing served item list fails the build (no blind publish)                                                                                          | API `generation` › fails closed…                     |
| **Authz**: STAFF reads runs but can't generate or publish; FULFILLMENT and anonymous refused; bad params 400; no storage keys returned                 | API `admin routes`                                   |
| Fetch endpoint: off without credentials or with a weak password, 401 + `WWW-Authenticate` on wrong ones, exact stored XML on right ones                | API `Merchant Center fetch endpoint`                 |
| A burst of change events queues one delayed job                                                                                                        | API `queueing`                                       |
| Forged payloads (extra keys, role, skip flags) refused; a deactivated or unprivileged requester refused                                                | API `queueing`, shared `generate-gmc job payload`    |
| **No N+1**: building 2 or 8 products (2 variants, images each) runs the same number of queries                                                         | API `query counts (no N+1)`                          |
| DB: published_at iff PUBLISHED; acknowledgement only on a published run; files only on built runs                                                      | migration CHECKs                                     |

## Manual verification

```bash
docker compose up -d
pnpm --filter @pgautohub/db exec prisma migrate deploy   # dev DB is behind (M5–M9 applied to pgautohub_test only)
pnpm build
GMC_FEED_USERNAME=merchant-center GMC_FEED_PASSWORD=<16+ chars> node apps/api/dist/main.js
node apps/api/dist/worker.js      # builds the feed hourly and after changes
curl -b cookies.txt -X POST http://localhost:4000/api/v1/feeds/gmc/runs      # as an owner
curl -b cookies.txt http://localhost:4000/api/v1/feeds/gmc/runs
curl -u merchant-center:<password> http://localhost:4000/api/v1/feeds/gmc.xml
```

## Known gaps, deliberately deferred

- **Merchant API push** (above). Until it exists, Google sees changes when it
  next fetches. Automatic item updates cover price and availability on crawled
  pages in between.
- **Item ids vs Shopify** (above). Decide before launch.
- **No `google_product_category`.** Google assigns one. Add a category mapping
  column if Google's choice is poor for wheels.
- **No `sale_price`.** The feed sends the current price only. Strike-through
  pricing in Shopping needs the compare-at price to be a genuine former price
  (Google's policy), and the JSON-LD doesn't send it either.
- **No `shipping` / `tax` attributes.** These are account settings (above).
- **No admin UI** for runs. The admin app has no feed pages yet; the routes are
  ready for it.
- **One halt email per kind per day.** Repeated halts on the same day don't
  email again; the runs are all listed.
