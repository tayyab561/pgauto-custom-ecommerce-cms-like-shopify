# M1 — Core Data Model

Status: complete. Schema lives in
[packages/db/prisma/schema.prisma](../../packages/db/prisma/schema.prisma);
migrations in `packages/db/prisma/migrations/`.

49 tables. Four of them came with M4 (see [inventory.md](inventory.md)), three with M5 (see [cart-checkout.md](cart-checkout.md)), one with M6 (see [payments.md](payments.md)), five with M7 (`discount_codes`, `discount_redemptions`, `payment_disputes`, `email_outbox`, `customer_tokens`; see [orders.md](orders.md)) one with M9 (`feed_runs`; see [gmc-feed.md](gmc-feed.md)) and one with the pre-launch pass (`store_identity`, a one-row deployment marker, deliberately not `store_id`; see [pre-launch.md](pre-launch.md)). Every rule in this document is enforced by
[`src/schema.test.ts`](../../packages/db/src/schema.test.ts), which introspects
the real Postgres schema rather than the Prisma file — a future migration that
breaks a convention fails the suite.

## ER diagram

```mermaid
erDiagram
    admin_users ||--o{ admin_recovery_codes : "falls back to"

    brands ||--o{ products : "supplies"
    categories ||--o{ categories : "parent of"
    categories ||--o{ product_categories : ""
    products ||--o{ product_categories : ""
    products ||--o{ product_option_types : "defines"
    product_option_types ||--o{ product_option_values : "allows"
    products ||--o{ variants : "sells as"
    variants ||--o{ variant_option_values : ""
    product_option_values ||--o{ variant_option_values : ""
    products ||--o{ product_images : "shows"
    variants ||--o{ product_images : "shows"
    media_assets ||--o{ product_images : "placed as"
    media_assets ||--o{ media_derivatives : "resized into"
    products ||--o{ product_tags : ""
    tags ||--o{ product_tags : ""
    collections ||--o{ collection_products : ""
    products ||--o{ collection_products : ""

    variants ||--|| inventory_items : "tracked by"
    inventory_items ||--o{ inventory_levels : "held at"
    locations ||--o{ inventory_levels : "stocks"
    suppliers ||--o{ locations : "owns"
    suppliers ||--o{ supplier_products : "offers"
    variants ||--o{ supplier_products : "matched to"
    suppliers ||--o| supplier_mapping_profiles : "read with"
    suppliers ||--o{ supplier_sync_runs : "synced by"
    inventory_levels ||..o{ inventory_ledger_entries : "explained by (values, no FK)"
    supplier_sync_runs ||..o{ inventory_ledger_entries : "wrote (values, no FK)"
    variants ||--o| variant_availability : "sold as"

    customers ||--o{ addresses : "ships to"
    customers ||--o{ carts : "fills"
    customers ||--o{ orders : "places"
    carts ||--o{ cart_lines : "holds"
    variants ||--o{ cart_lines : ""
    carts ||--o| checkouts : "checked out by"
    shipping_rates ||--o{ checkouts : "chosen in"
    checkouts |o--o| orders : "places"
    checkouts ||--o{ inventory_reservations : "holds stock by"
    orders ||--o{ inventory_reservations : "inherits"
    inventory_levels ||--o{ inventory_reservations : "reserved at"
    variants ||--o{ inventory_reservations : ""

    orders ||--o{ order_lines : "itemizes"
    variants ||--o{ order_lines : ""
    orders ||--o{ payments : "charged by"
    orders ||--o{ shipments : "fulfilled by"
    suppliers ||--o{ shipments : "ships"
    locations ||--o{ shipments : "ships from"
    shipments ||--o{ shipment_lines : "contains"
    order_lines ||--o{ shipment_lines : ""
    orders ||--o{ refunds : "refunded by"
    payments ||--o{ refunds : "reverses"
    payments ||..o{ payment_webhook_events : "reported by (values, no FK)"
    payments ||--o{ payment_disputes : "disputed by"
    orders ||--o{ payment_disputes : "has"
    discount_codes ||--o{ discount_redemptions : "redeemed as"
    orders ||--o| discount_redemptions : "used"
    discount_codes |o--o{ checkouts : "applied to"
    orders |o--o{ email_outbox : "emails"
    customers ||--o{ customer_tokens : "issued"
    feed_runs |o..o{ feed_runs : "compared with (value, no FK)"
    orders ||..o{ inventory_ledger_entries : "sold by SALE rows (value, no FK)"

    products {
        string id PK
        string brand_id FK
        string slug UK
        enum status
        datetime published_at
        string description_html "sanitized on write"
        string product_type
        string vendor
    }
    variants {
        string id PK
        string product_id FK
        string sku UK
        string mpn "supplier match key"
        int price_minor
        string currency
    }
    inventory_levels {
        string id PK
        string inventory_item_id FK
        string location_id FK
        int on_hand
        int reserved
    }
    inventory_ledger_entries {
        string id PK
        string inventory_item_id "value, no FK"
        string location_id "value, no FK"
        string sku "snapshot"
        int delta
        int on_hand_after
        enum reason "OPENING ADJUSTMENT SUPPLIER_SYNC SYNC_ROLLBACK SALE"
        string sync_run_id "value, no FK"
        string order_id "value, no FK; SALE rows only"
        string reverses_entry_id
        string actor_email "snapshot"
    }
    supplier_mapping_profiles {
        string id PK
        string supplier_id FK, UK
        json config "format, locations, skuFallback, excludeSkus"
    }
    supplier_sync_runs {
        string id PK
        string supplier_id FK
        enum status "ANALYZING to ROLLED_BACK, or HALTED"
        string storage_key "uploaded file in S3"
        string checksum "sha256"
        json anomalies
        json report "dry-run diff"
        datetime applied_at
        datetime rolled_back_at
    }
    variant_availability {
        string variant_id PK, FK
        enum status "IN_STOCK OUT_OF_STOCK UNAVAILABLE"
        int available_quantity
        json locations
        int price_minor
        string currency
        datetime refreshed_at
    }
    locations {
        string id PK
        string code UK
        string supplier_id FK "owning supplier"
    }
    supplier_products {
        string id PK
        string supplier_id FK
        string variant_id FK "nullable when unmatched"
        string supplier_sku
        string supplier_mpn
        datetime last_synced_at
        string last_sync_source
    }
    orders {
        string id PK
        int order_number UK
        string customer_id FK
        enum status
        int total_minor
        string idempotency_key UK "checkout id + client key"
        json shipping_address "snapshot"
        string shipping_method "rate name snapshot"
        string tax_provider "stripe or none (dev/test)"
        string tax_reference "Stripe Tax calculation"
        string tax_transaction_reference "Stripe Tax transaction, after payment"
        datetime paid_at "set when PAID"
    }
    payments {
        string id PK
        string order_id FK
        string gateway "stripe"
        string gateway_payment_id "UK with gateway"
        enum status
        int amount_minor "order total, server-side"
    }
    payment_disputes {
        string id PK
        string gateway_dispute_id UK
        string status "gateway word: needs_response, won, lost"
        int amount_minor
        datetime closed_at
    }
    discount_codes {
        string id PK
        string code UK "upper case"
        enum kind "PERCENTAGE (bps) or FIXED"
        int value
        int usage_limit "null = unlimited"
    }
    discount_redemptions {
        string id PK
        string order_id UK
        int amount_minor
    }
    email_outbox {
        string id PK
        string dedupe_key UK "also the provider idempotency key"
        enum status "PENDING SENT FAILED"
        int attempts
        boolean sensitive "bodies erased once sent"
    }
    feed_runs {
        string id PK
        enum status "PUBLISHED HALTED UNCHANGED FAILED"
        int item_count
        string storage_key "XML in object storage"
        string items_key "item list (JSON) for the next diff"
        datetime published_at "served = latest; CHECK set iff PUBLISHED"
        datetime acknowledged_at "halted run published on purpose"
    }
    store_identity {
        int id PK "always 1 (CHECK)"
        string store_key "STORE_ID of the deployment that owns this database"
    }
    customer_tokens {
        string id PK
        enum purpose "PASSWORD_RESET or EMAIL_VERIFICATION"
        string token_hash UK "SHA-256 only"
        datetime expires_at
        datetime used_at "single use"
    }
    payment_webhook_events {
        string id PK
        string gateway
        string event_id "UK with gateway: exactly-once key"
        string type
        string gateway_payment_id "value, no FK"
        string order_id "value, no FK"
        string outcome
    }
    checkouts {
        string id PK
        string cart_id FK, UK
        enum status "OPEN COMPLETED"
        string email
        json shipping_address
        string shipping_rate_id FK
        string order_id FK, UK
    }
    inventory_reservations {
        string id PK
        string checkout_id FK
        string order_id FK "set when placed"
        string inventory_level_id FK
        string variant_id FK
        int quantity
        enum status "ACTIVE RELEASED COMMITTED"
        datetime expires_at
        datetime committed_at "M6: payment"
    }
    shipping_rates {
        string id PK
        string name
        enum kind "FLAT WEIGHT PRICE"
        int amount_minor
        int free_over_minor
        boolean is_active
    }
    admin_users {
        string id PK
        string email UK
        string password_hash "argon2id"
        enum role
        string totp_secret
        datetime totp_enabled_at
        boolean is_active
    }
    audit_logs {
        string id PK
        enum actor_type
        string actor_id "no FK — survives deletion"
        string actor_email "snapshot"
        string action
        string subject_type
        string subject_id
        json before
        json after
        string ip
    }
    import_runs {
        string id PK
        enum status "ANALYZING to APPLIED"
        string storage_key "uploaded CSV in S3"
        int create_count
        int update_count
        int error_count
        json report "per-row dry-run result"
        string actor_id "no FK, as audit_logs"
        datetime applied_at
    }
```

`audit_logs` has no foreign key to `admin_users` on purpose: the trail must
remain readable after an actor is deleted, so the actor's id and email are
recorded as values rather than as a reference. It is also **append-only in
the database**: triggers reject `UPDATE`, `DELETE` and `TRUNCATE` on every
connection, the application's included (migration
`20261205090000_audit_log_append_only`, hardening pass 1). `admin_users` holds identity
only — sessions live in Redis (ADR 0003), which is what makes revocation
immediate.

`import_runs` stands alone for the same reason. A CSV import is analyzed
first (a dry run that writes only the `report`), and applied only on an
explicit second request. The row is the record of what was previewed and who
applied it, so it must outlive both the actor and any product it touched.

## Design decisions

### Categories use a materialized path, not a nested set

`categories.path` holds `/wheels/alloy/`. Reads are prefix scans
(`WHERE path LIKE '/wheels/%'`), which the `path` index serves directly.

The alternative, a nested set (`lft`/`rgt`), makes subtree reads marginally
faster but rewrites **half the table** on every insert or move. This catalog is
2–3 levels deep with a handful of categories that change rarely, so the nested
set's write cost buys nothing. A materialized path also survives being edited by
hand, which matters for a solo operator.

Cost, stated honestly: moving a category rewrites the `path` of its descendants.
That is a bounded, rare operation here.

### Money

Every monetary column is `*_minor` (integer minor units) beside a `currency`
column. Tests assert three things: no `double precision`, `real`, `numeric`, or
`money` column exists **anywhere** in the schema; every `*_minor` column is an
`integer`; and every table holding money also has a `currency` column.

Arithmetic lives only in `packages/shared` money utilities.

### Availability: never stored on the level, materialized once

`inventory_levels` stores `on_hand` and `reserved`. `available` is
`on_hand - reserved`. There is deliberately **no** `available` column on the
level — a stored copy is a value that can drift from its inputs. A test
asserts the column's absence.

What the storefront, the GMC feed and cart validation read is
`variant_availability` (M4): a derived snapshot per variant, written **only**
by `AvailabilityService.refresh` in a queued job and rebuilt in full every 15
minutes (CLAUDE.md: materialize and refresh via jobs, never evaluate in a
request). All three consumers read the same row, which is what makes them
unable to disagree. Details: [inventory.md](inventory.md#availability-one-truth).

### Reservations: `reserved` is a sum, kept by one writer (M5)

`inventory_reservations` holds units at one level for one checkout, and for
its order once placed. `inventory_levels.reserved` always equals the sum of
the level's `ACTIVE` reservations; only
`apps/api/src/inventory/inventory-reservations.ts` writes it, under row
locks, in the same transaction as the reservation rows (a test enforces both
the single writer and the sum). Reservations are operational, not
accounting: unlike the ledger they have foreign keys and cascade with their
level, variant or checkout.

Payment (M6) **commits** an order's reservations: in one transaction they
become `COMMITTED` (with `committed_at`; a CHECK ties the two), `reserved`
falls in `inventory-reservations.ts`, and `on_hand` falls by the same units
through a `SALE` ledger row written by `inventory-ledger.ts`.

`products.min_order_quantity` / `order_quantity_step` (wheels 4 / 4) are
copied into `variant_availability` by the refresh job, so the page, the feed
and the cart read the quantity rule from the same row as the price.

### The inventory ledger has no foreign keys

`inventory_ledger_entries` (M4) records every change to `on_hand`. Like
`audit_logs`, it stores ids, SKU and location code as values: the history must
outlive a deleted variant, and a catalog cascade must never run into the
table's append-only trigger. Triggers reject `UPDATE`, `DELETE` and
`TRUNCATE`; another trigger rejects a sync run's row at a location its
supplier doesn't own. `on_hand` is always the sum of a level's deltas (the
seed writes an `OPENING` row per level). A `SALE` row (M6) carries the paid
order's id in `order_id`, and a CHECK makes `order_id` present exactly on
`SALE` rows.

### Webhook events are the exactly-once key (M6)

`payment_webhook_events` has one row per gateway event that was processed,
unique on `(gateway, event_id)`, inserted in the same transaction as the
event's effect. A redelivered event finds its row and changes nothing. Like
the ledger it stores ids as values, no FKs: it is a record of what the
provider said, and must survive whatever happens to the order.
`payments (gateway, gateway_payment_id)` is unique too, so one PaymentIntent
can never be two payment rows.

### Order data is snapshotted, not joined

- `orders.shipping_address` / `billing_address` are JSONB snapshots, not FKs to
  `addresses`. Editing your address book must never rewrite order history.
- `order_lines` copies `title`, `sku`, and `options_snapshot` from the variant,
  and its `variant_id` FK is `ON DELETE SET NULL`. A deleted product must not
  destroy the record of what was sold.

An order is an accounting record. It is immutable by construction.

### Soft deletes: customers only

`deleted_at` exists on exactly one table, `customers`, because orders must keep
their customer link for accounting and history after an account closes. A test
asserts no other table has the column — everything else is hard-deleted, so
"deleted" needs no interpretation and queries need no filter.

### Supplier matching

`supplier_products` is the supplier's row for one of our variants.

- **Primary match:** `supplier_mpn` → `variants.mpn` (indexed both sides).
- **Fallback:** a configurable per-supplier transform of `supplier_sku` →
  `variants.sku`, applied **only** when the primary match misses (M4).
- `variant_id` is **nullable**: an unmatched supplier row still gets stored so
  the M4 dry-run diff can report it instead of silently dropping it.
- `@@unique([supplier_id, supplier_sku])` is the sync upsert key and is what
  structurally prevents one supplier's file from touching another's rows.
- `last_synced_at` / `last_sync_source` record provenance on every row
  (`sync:<run id>` once M4 has synced it).
- `locations.supplier_id` (M4) names the warehouse's owner. A supplier's sync
  may write stock only at locations it owns; the seed gives FL to RimSource
  and TX to AutoCare.

The seed deliberately leaves some car-care rows with a null `supplier_mpn` so
M4's fallback path has data to exercise.

### Dropship-shaped fulfillment

`shipments` carries both `supplier_id` and `location_id`, both nullable. Orders
split into one shipment per supplier warehouse (FL/TX). Nullable columns leave
room for self-fulfillment later without a migration.

## Indexes and the query each serves

| Table                       | Index                                          | Serves                                            |
| --------------------------- | ---------------------------------------------- | ------------------------------------------------- |
| `admin_users`               | `email` unique                                 | admin login                                       |
| `admin_users`               | `(role)`                                       | role-filtered admin user list                     |
| `admin_recovery_codes`      | `(admin_user_id)`                              | recovery-code lookup during a 2FA challenge       |
| `audit_logs`                | `(actor_type, actor_id)`                       | "what did this user do"                           |
| `audit_logs`                | `(subject_type, subject_id)`                   | "what happened to this record"                    |
| `audit_logs`                | `(action, created_at)`                         | action feed, newest first                         |
| `products`                  | `(brand_id)`                                   | brand landing pages                               |
| `products`                  | `(status, published_at)`                       | storefront list: active + published, newest first |
| `products`                  | `slug` unique                                  | product page lookup by URL                        |
| `categories`                | `(parent_id)`                                  | child category lookup                             |
| `categories`                | `(path)`                                       | subtree prefix scan for a category page           |
| `product_categories`        | PK `(product_id, category_id)`                 | a product's categories                            |
| `product_categories`        | `(category_id)`                                | category listing page                             |
| `variants`                  | `(product_id)`                                 | variant load on the product page                  |
| `variants`                  | `(mpn)`                                        | M4 supplier MPN match                             |
| `variants`                  | `sku` unique                                   | CSV import and sync SKU lookup                    |
| `variant_option_values`     | `(option_value_id)`                            | filter by option (size, finish)                   |
| `product_images`            | `(product_id)`, `(variant_id)`                 | gallery render                                    |
| `product_tags`              | `(tag_id)`                                     | tag listing page                                  |
| `collection_products`       | PK `(collection_id, product_id)`               | collection page in position order                 |
| `collection_products`       | `(product_id)`                                 | "which collections is this product in"            |
| `supplier_products`         | `(supplier_id, supplier_sku)` unique           | sync upsert key                                   |
| `supplier_products`         | `(supplier_mpn)`                               | primary sync match                                |
| `supplier_products`         | `(variant_id)`                                 | reverse lookup: suppliers for a variant           |
| `inventory_items`           | `variant_id` unique                            | availability lookup                               |
| `inventory_levels`          | `(inventory_item_id, location_id)` unique      | per-location level upsert                         |
| `inventory_levels`          | `(location_id)`                                | per-warehouse stock reports                       |
| `locations`                 | `(supplier_id)`                                | a supplier's warehouses (sync isolation)          |
| `inventory_ledger_entries`  | `(inventory_item_id, location_id, created_at)` | a level's history; ledger-sum checks              |
| `inventory_ledger_entries`  | `(variant_id, created_at)`                     | admin ledger filtered by variant                  |
| `inventory_ledger_entries`  | `(sync_run_id)`                                | a run's rows; rollback                            |
| `supplier_mapping_profiles` | `supplier_id` unique                           | one profile per supplier                          |
| `supplier_sync_runs`        | `(supplier_id, created_at)`                    | run history; supersede / latest-run checks        |
| `supplier_sync_runs`        | `(status, created_at)`                         | runs by state                                     |
| `variant_availability`      | `variant_id` PK                                | `forVariants` hot-path read                       |
| `variant_availability`      | `(status)`                                     | admin availability filter                         |
| `addresses`                 | `(customer_id)`                                | account address book                              |
| `carts`                     | `(customer_id)`                                | cart merge on login                               |
| `carts`                     | `(status, updated_at)`                         | abandoned-cart sweep job                          |
| `cart_lines`                | `(cart_id, variant_id)` unique                 | add-to-cart upsert                                |
| `cart_lines`                | `(variant_id)`                                 | variant deletion cascade                          |
| `checkouts`                 | `cart_id` unique, `order_id` unique            | one checkout per cart, one order per checkout     |
| `checkouts`                 | `(shipping_rate_id)`                           | rate deletion (SET NULL)                          |
| `checkouts`                 | `(status, updated_at)`                         | stale-checkout reporting                          |
| `inventory_reservations`    | `(checkout_id, status)`                        | a checkout's active holds                         |
| `inventory_reservations`    | `(order_id)`                                   | release on order cancellation                     |
| `inventory_reservations`    | `(status, expires_at)`                         | expiry sweep                                      |
| `inventory_reservations`    | `(inventory_level_id)`, `(variant_id)`         | reserved = Σ active per level; cascades           |
| `shipping_rates`            | `(is_active, position)`                        | active rates in admin order                       |
| `orders`                    | `(customer_id)`                                | customer order history                            |
| `orders`                    | `(status, placed_at)`                          | admin order list                                  |
| `orders`                    | `idempotency_key` unique                       | duplicate order-submit protection                 |
| `orders`                    | `order_number` unique                          | human-facing order lookup                         |
| `order_lines`               | `(order_id)`                                   | order detail                                      |
| `order_lines`               | `(variant_id)`                                 | product sales reporting                           |
| `payments`                  | `(order_id)`                                   | order payment history                             |
| `payments`                  | `(gateway, gateway_payment_id)` unique         | Stripe webhook → payment lookup                   |
| `payment_webhook_events`    | `(gateway, event_id)` unique                   | exactly-once webhook processing                   |
| `payment_webhook_events`    | `(order_id)`                                   | an order's webhook history                        |
| `inventory_ledger_entries`  | `(order_id)`                                   | an order's SALE rows                              |
| `shipments`                 | `(order_id)`, `(supplier_id)`, `(location_id)` | fulfillment queues per supplier                   |
| `shipment_lines`            | `(order_line_id)`                              | fulfilled-quantity rollup                         |
| `refunds`                   | `(order_id)`, `(payment_id)`                   | refund history                                    |
| `refunds`                   | `(status, created_at)`                         | reconcile job: pending refunds to send            |

A test asserts that **every** foreign key in the database is the leading column
of some index, so this table cannot silently fall out of date.

## Adding `store_id` later (v3 multi-tenancy)

Not built now (ADR 0002). The retrofit path, so nothing here forecloses it:

1. Add `stores`, then a nullable `store_id` to every root-owned table
   (`products`, `collections`, `categories`, `customers`, `orders`, `carts`,
   `locations`, `suppliers`, `tags`, `brands`). Child tables reach their store
   through their parent and need no column.
2. Backfill every row to the single existing store, then set `NOT NULL`.
3. Change scoped unique constraints to composites: `products.slug` becomes
   `(store_id, slug)`, likewise `variants.sku`, `categories.slug`,
   `collections.slug`, `customers.email`, `locations.code`, `suppliers.code`.
   **This is the only genuinely invasive step**, which is why the uniques above
   are single-column today rather than spread across composite keys that would
   need rebuilding anyway.
4. Prepend `store_id` to the leading position of hot-path indexes.
5. Enforce scoping in one place — the service layer's base query builder — plus
   Postgres row-level security as a backstop.

The reason this is deferrable: every step is mechanical. Building tenancy into
an application that does not yet work would tax every query in every module for
a second store that may never exist.

## Verifying

```bash
docker compose up -d
pnpm --filter @pgautohub/db test
```

The suite provisions a dedicated `pgautohub_test` database: create if absent →
`prisma migrate deploy` → seed. Nothing in the test path drops a database or a
schema, so running tests can never destroy development data.

To re-prove that migrations apply to a genuinely empty database — worth doing
before a release — reset it by hand. This **destroys all data** in the target
database and must never be pointed at production:

```bash
pnpm --filter @pgautohub/db exec prisma migrate reset --force
```
