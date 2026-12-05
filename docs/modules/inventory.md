# M4 — Inventory + Supplier Sync ⭐

Status: complete. The flagship module (ADR 0002). Guarantees and the sync
flow it implements: [architecture.md](../architecture.md#data-flow-supplier-sync-flagship-workflow).

Per-location stock with an append-only ledger, manual adjustments, supplier
mapping profiles, supplier file sync (dry run → anomaly check → explicit
apply → rollback), and `AvailabilityService`, the one place the storefront,
the GMC feed and cart validation get "can this be bought, and for how much".

## Shape

| Concern                        | Where                                                     | Note                                                        |
| ------------------------------ | --------------------------------------------------------- | ----------------------------------------------------------- |
| Profiles, row schemas, halt    | `packages/shared/src/inventory/supplier-profiles.ts`      | one zod row schema per format; `detectSyncAnomalies` (pure) |
| Availability rule + renderings | `packages/shared/src/inventory/availability.ts`           | `deriveAvailability`, schema.org and GMC mappers            |
| Route / job payload schemas    | `packages/shared/src/schemas/inventory.ts`, `jobs.ts`     | strict zod                                                  |
| Decimal → cents, swing size    | `packages/shared/src/money.ts`                            | `parseDecimalToMinor`, `changeBasisPoints` — no floats      |
| The only writer of `on_hand`   | `apps/api/src/inventory/inventory-ledger.ts`              | lock level → update → ledger row, one transaction           |
| Manual adjustments, lists      | `apps/api/src/inventory/inventory.service.ts`             |                                                             |
| File → diff                    | `apps/api/src/inventory/supplier-matcher.ts`              | pure; sees one supplier's data only                         |
| Sync lifecycle                 | `apps/api/src/inventory/supplier-sync.service.ts`         | analyze / apply / rollback, compare-and-set states          |
| Profiles                       | `apps/api/src/inventory/supplier-profiles.service.ts`     | targets must be locations the supplier owns                 |
| Availability                   | `apps/api/src/inventory/availability.service.ts`          | `refresh` (worker) is the only writer; `forVariants` reads  |
| Refresh triggers               | `apps/api/src/inventory/availability-refresh.listener.ts` | batches domain events into refresh jobs                     |
| Ledger + isolation triggers    | migration `20261205120000_inventory_and_supplier_sync`    | append-only, supplier-location check, CHECK constraints     |

New tables: `inventory_ledger_entries`, `supplier_mapping_profiles`,
`supplier_sync_runs`, `variant_availability`. `locations` gained
`supplier_id` (the warehouse's owner). ER diagram: [data-model.md](data-model.md).

## Endpoints

| Method | Route                             | Permission        | Notes                                                           |
| ------ | --------------------------------- | ----------------- | --------------------------------------------------------------- |
| GET    | `/api/v1/inventory/levels`        | `inventory:read`  | `locationId`, `sku`, `page`, `perPage` (≤ 100)                  |
| GET    | `/api/v1/inventory/ledger`        | `inventory:read`  | `variantId`, `locationId`, `syncRunId`; newest first            |
| GET    | `/api/v1/inventory/availability`  | `inventory:read`  | stored snapshots; `status` filter                               |
| POST   | `/api/v1/inventory/adjustments`   | `inventory:write` | `{mode: 'delta'\|'set', variantId, locationId, quantity, note}` |
| GET    | `/api/v1/suppliers`               | `supplier:read`   | with owned locations and profile                                |
| GET    | `/api/v1/suppliers/:id/profile`   | `supplier:read`   |                                                                 |
| PUT    | `/api/v1/suppliers/:id/profile`   | `supplier:write`  | `supplierProfileConfigSchema`; unknown keys are a 400           |
| POST   | `/api/v1/suppliers/:id/sync-runs` | `supplier:sync`   | multipart `file` (CSV, ≤ 20 MB); returns `ANALYZING`            |
| GET    | `/api/v1/sync-runs`               | `supplier:read`   | history without the report; `supplierId`, `status`              |
| GET    | `/api/v1/sync-runs/:id`           | `supplier:read`   | full dry-run report                                             |
| POST   | `/api/v1/sync-runs/:id/apply`     | `supplier:sync`   | `PREVIEW_READY → APPLYING`; 400 for a halted run                |
| POST   | `/api/v1/sync-runs/:id/rollback`  | `supplier:sync`   | latest applied run of that supplier only                        |

Roles: OWNER and ADMIN hold every permission above. STAFF and FULFILLMENT can
read inventory; STAFF can also read suppliers and runs. Neither can adjust,
sync, apply, roll back or edit a profile. Every service method checks the
permission itself (the controller check is early rejection), so the worker is
held to the same rule.

## Stock and the ledger

`inventory_levels` holds `on_hand` and `reserved` per variant per location;
`available = on_hand − reserved` is still never stored on the level. Every
change to `on_hand` goes through `changeLevel` in `inventory-ledger.ts`:

```
lock the level row (SELECT … FOR UPDATE; create at 0 if absent)
update on_hand
insert the ledger row (delta, on_hand_after, reason, actor, sync run)
— same transaction client, plus the audit entry for adjustments —
emit inventory.changed after commit
```

So `on_hand` is always the sum of that level's ledger deltas. The seed writes
an `OPENING` row per level so this holds from the first boot. Reasons:
`OPENING`, `ADJUSTMENT`, `SUPPLIER_SYNC`, `SYNC_ROLLBACK`.

The database holds the line on its own:

- Triggers reject `UPDATE`, `DELETE`, `TRUNCATE` on `inventory_ledger_entries`
  (same mechanism as `audit_logs`).
- `CHECK`s: `on_hand ≥ 0`, `reserved ≥ 0`, `on_hand_after ≥ 0`, delta ≠ 0
  (except `OPENING`), and sync/rollback rows carry a run id while nothing else
  does.
- A trigger rejects any ledger row whose sync run belongs to a different
  supplier than the location's owner.

The ledger has **no foreign keys**, like `audit_logs`: ids, SKU and location
code are values, so history survives a deleted variant, and a catalog cascade
can never collide with the append-only trigger. (The seed's reset therefore
leaves old ledger rows behind in dev and test databases; they reference ids
that no longer exist and harm nothing.)

## Supplier sync: analyze, halt or preview, apply, roll back

```
upload ─► ANALYZING ──(worker: parse, match, diff)──► PREVIEW_READY ──apply──► APPLYING ─► APPLIED ──rollback──► ROLLING_BACK ─► ROLLED_BACK
                 │                                        │                        │
                 ├─ unreadable file ─► FAILED             └─ anomaly ─► HALTED      ├─ anomaly on re-diff ─► HALTED
                 └─ anomaly ─────────► HALTED  (terminal: never applied)            └─ error ─► FAILED (nothing written)
```

1. **Profile.** Each supplier has one `supplier_mapping_profiles` row:
   `format` (picks the zod row schema), `locations` (file warehouse → our
   location code, each owned by this supplier), `skuFallback` (strip
   prefix/suffix, uppercase) and `excludeSkus` (`*` globs). Two formats ship:
   `rimsource-wide-v1` (one row per part, `qty_<key>` per warehouse, cost in
   dollars) and `autocare-long-v1` (one row per part per warehouse, cost in
   cents). A new supplier shape is a new format + row schema in shared.
2. **Parse.** Every row goes through the profile's schema. A bad cell (a
   negative or decimal quantity, a cost with three decimals, an unmapped
   warehouse) is an error row in the report, never a guess. A file missing a
   required column fails as a whole (`FAILED`, nothing written).
3. **Match**, per supplier SKU: an existing link in this supplier's
   `supplier_products` → MPN (case-insensitive) → the fallback SKU transform,
   tried only when the others miss. An MPN matching two variants is an error
   row; a linked SKU whose MPN now disagrees with the variant is an error row.
   Repeated supplier SKUs, and different supplier SKUs resolving to one
   variant, are **summed per location**. Unmatched rows are stored with
   `variant_id = NULL` so they show up in every report.
4. **Exclude.** A row is left untouched if its supplier SKU or our SKU matches
   an exclusion rule — or if the variant is carried by **another supplier**.
5. **Diff** against current levels at this supplier's locations only. Rows
   absent from the file are reported as `missing` and left as they are.
6. **Anomaly check** (`detectSyncAnomalies`). Any hit → `HALTED`, a
   `sync.halted` event and a warning in the log; nothing is written. Limits
   are constants, not settings:

   | Check              | Halts when                                                            |
   | ------------------ | --------------------------------------------------------------------- |
   | `mass_zero_out`    | > 30% of this supplier's in-stock levels would drop to 0 (and ≥ 2 do) |
   | `error_rate`       | > 20% of rows are invalid (and ≥ 3 are)                               |
   | `missing_products` | > 30% of already-linked products are absent (once ≥ 10 are linked)    |
   | `cost_swings`      | > 10% of cost changes move ≥ 50% (and ≥ 3 do)                         |

7. **Apply** is one transaction: advisory lock per supplier → refuse if a
   newer run for the supplier is already applied (an old file must not move
   stock back in time) → lock the supplier's level rows → **re-parse and
   re-diff** against them → **re-run the anomaly check** → upsert
   `supplier_products` (cost, MPN, title, link, `last_synced_at`,
   `last_sync_source = sync:<run>`) → one `changeLevel` per changed level →
   run `APPLIED` → `supplier_sync.applied` audit entry. Events after commit.
   One attempt: a failure leaves the run `FAILED` with nothing written.
8. **Rollback** (latest applied run of that supplier only, newest first):
   one transaction appends a `SYNC_ROLLBACK` row reversing each of the run's
   `SUPPLIER_SYNC` rows (`reverses_entry_id` points at the original). If stock
   has since fallen below what the reversal would remove, the level stops at
   0 and the row records the delta actually applied. Costs return to their
   previous value only where nothing has changed them since. Failure puts the
   run back to `APPLIED` with a note.

The worker acts as whoever confirmed (`JobActorService`): a requester demoted
or deactivated since gets their apply refused (`FAILED`) or their rollback
refused (run stays `APPLIED`).

At catalog scale (1,500 rows, 300 changes, measured on the dev machine):
analyze ≈ 1 s, apply ≈ 8 s, rollback ≈ 2 s, inside a 120 s transaction budget.

## Availability: one truth

`variant_availability` holds one row per variant: status (`IN_STOCK`,
`OUT_OF_STOCK`, `UNAVAILABLE`), sellable quantity, per-location breakdown,
price, compare-at, currency.

- **Written only by `AvailabilityService.refresh`**, in the worker
  (`inventory.refresh-availability`). The listener queues a targeted refresh
  for every `inventory.changed`, `variant.price_changed`, `variant.updated`,
  `product.created/updated/status_changed`, batched per tick (a sync that
  changes 1,500 levels queues two jobs). The worker also rebuilds everything
  every 15 minutes and once at start, which repairs anything a lost enqueue
  missed. Only rows whose content changed are written; those emit
  `availability.changed` — the event the M9 feed will bind to.
- **Read by `forVariants`**: one query, no computation, so no request ever
  evaluates stock live. The page's JSON-LD (`schemaOrgAvailability`) and the
  feed (`gmcAvailability`) render from the same stored status, so they cannot
  disagree; between a change and its refresh both show the old value together.
- **Fails closed.** A variant with no row yet is `UNAVAILABLE`: no offer, no
  feed item, never a $0 price.
- Rule (`deriveAvailability`): product not `ACTIVE` → `UNAVAILABLE`;
  untracked → `IN_STOCK`; otherwise in stock when Σ max(0, on_hand − reserved)
  over active locations ≥ the product's minimum quantity (M5: a wheel with
  three left is not a set, so it is `OUT_OF_STOCK` for page, feed and cart
  alike). The snapshot also carries `min_quantity` / `quantity_step`.
  See [cart-checkout.md](cart-checkout.md).

## Domain events

| Event                      | When                                                               |
| -------------------------- | ------------------------------------------------------------------ |
| `inventory.changed`        | one per level whose `on_hand` changed (adjustment, sync, rollback) |
| `availability.changed`     | refresh wrote a different snapshot for these variants              |
| `supplier.profile_updated` | profile saved                                                      |
| `sync.analyzed`            | dry run finished (halted or not)                                   |
| `sync.halted`              | an anomaly check tripped, at analyze or at apply                   |
| `sync.applied`             | apply committed                                                    |
| `sync.rolled_back`         | rollback committed                                                 |

## Properties, and the test that holds each one

| Property                                                                                   | Test                                                         |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------ |
| Analyze writes only the report; apply writes stock, ledger, links and audit together       | `apps/api/src/inventory/supplier-sync.test.ts`               |
| `on_hand` equals the sum of its ledger rows after adjustments, apply and rollback          | `supplier-sync.test.ts`, `inventory.test.ts`, `seed.test.ts` |
| Duplicate rows and duplicate MPNs are summed per location; fallback SKU match works        | `supplier-sync.test.ts`                                      |
| Excluded SKUs and rows with bad cells are left untouched                                   | `supplier-sync.test.ts`                                      |
| **Anomaly halt**: mass zero-out, error rate, cost swings, truncated file each halt         | `supplier-sync.test.ts`                                      |
| A halted run can't be applied, by API or by a forged job                                   | `supplier-sync.test.ts`                                      |
| A clean preview halts at apply if stock moved since                                        | `supplier-sync.test.ts`                                      |
| **Supplier isolation**: B's SKUs/MPNs in A's file change nothing of B's                    | `supplier-sync.test.ts`                                      |
| A profile can't map to another supplier's warehouse; a tampered one fails the run          | `supplier-sync.test.ts`                                      |
| The database rejects a run's ledger row at another supplier's location                     | `supplier-sync.test.ts`                                      |
| Rollback appends compensating rows, clamps at 0, restores costs, can't run twice           | `supplier-sync.test.ts`                                      |
| Only the latest run rolls back; an older file can't be applied over a newer one            | `supplier-sync.test.ts`                                      |
| Of three concurrent confirmations exactly one succeeds                                     | `supplier-sync.test.ts`                                      |
| **Authz**: STAFF refused at the service and over HTTP (sync, apply, rollback, profile)     | `supplier-sync.test.ts`                                      |
| **Authz**: STAFF and FULFILLMENT can't adjust stock (service and HTTP)                     | `inventory.test.ts`                                          |
| A demoted requester's apply fails; a deactivated one's rollback leaves the run applied     | `supplier-sync.test.ts`                                      |
| **Ledger immutability**: UPDATE, DELETE, TRUNCATE refused; invariant-breaking rows refused | `inventory.test.ts`                                          |
| Stock can't go negative; no source file but `inventory-ledger.ts` writes a level           | `inventory.test.ts`                                          |
| An adjustment whose audit entry fails is rolled back                                       | `inventory.test.ts`                                          |
| A stock change reaches page and feed renderings together, only via the refresh job         | `inventory.test.ts`                                          |
| Availability reads are one query; a never-refreshed variant is UNAVAILABLE                 | `inventory.test.ts`                                          |
| A burst of stock events queues one refresh job                                             | `inventory.test.ts`                                          |
| **No N+1**: levels, ledger, availability and sync-run lists have constant query counts     | `inventory.test.ts`, `supplier-sync.test.ts`                 |
| Row schemas: quantities, dollar/cent costs, unmapped warehouses, globs, halt thresholds    | `packages/shared/src/inventory/supplier-profiles.test.ts`    |
| Page and feed mappers agree for every status                                               | `packages/shared/src/inventory/availability.test.ts`         |
| Job payloads carrying a role or an override flag are refused                               | `packages/shared/src/jobs.test.ts`                           |
| Seed: each warehouse owned by its supplier, profiles map only to owned locations           | `packages/db/src/seed.test.ts`                               |

## Manual verification

```bash
docker compose up -d
pnpm --filter @pgautohub/db exec prisma migrate deploy
pnpm --filter @pgautohub/db seed          # resets dev data; writes profiles + opening ledger
pnpm --filter @pgautohub/api build
node apps/api/dist/main.js                # API on :4000
node apps/api/dist/worker.js              # second terminal: runs the dry run, apply, refresh
```

Log in as an owner (`apps/api/src/scripts/create-admin.ts`), keep the cookie,
then look up RimSource's id with `GET /api/v1/suppliers`. A file restating two
seeded wheels (RimSource's SKUs are ours with an `RS-` prefix):

```csv
part_number,mfr_part_no,description,cost,qty_fl
RS-WHL-001-178-GB,,17x8 Gloss Black,250.00,3
RS-WHL-001-178-SL,,17x8 Silver,250.00,0
```

```bash
curl -b cookies.txt -F file=@rimsource.csv http://localhost:4000/api/v1/suppliers/<id>/sync-runs
curl -b cookies.txt http://localhost:4000/api/v1/sync-runs/<run>      # PREVIEW_READY + report
curl -b cookies.txt -X POST http://localhost:4000/api/v1/sync-runs/<run>/apply
curl -b cookies.txt "http://localhost:4000/api/v1/inventory/ledger?syncRunId=<run>"
curl -b cookies.txt -X POST http://localhost:4000/api/v1/sync-runs/<run>/rollback
```

A file that zeroes most of the catalog comes back `HALTED`, and `apply` on it
is a 400.

## Decisions worth knowing

- **Warehouses belong to suppliers.** `locations.supplier_id` is what "A
  never touches B" is enforced against: in the profile check, in the matcher's
  context, and in the ledger trigger. Seed: FL → RimSource, TX → AutoCare.
- **A variant belongs to the first supplier that links it.** The matcher
  refuses a variant another supplier already carries (the seed keeps them
  disjoint, and `seed.test.ts` asserts it). Selling one variant from two
  suppliers would need an explicit "shared variant" rule; nothing needs it yet.
- **Absent rows are left unchanged, not zeroed.** A supplier that stops
  listing a part is reported under `missing`; a mass disappearance halts.
  Zeroing on absence would make a truncated file the most dangerous file.
- **Sync never touches our prices.** Supplier cost lands in
  `supplier_products.cost_minor`; `variants.price_minor` is ours. That is why
  the swing check is on cost.
- **Availability is a materialized snapshot**, per CLAUDE.md's "materialize +
  refresh via jobs". `inventory_levels` still stores no `available` column;
  the snapshot is a derived table with exactly one writer and a full rebuild
  every 15 minutes, so drift is bounded and self-healing.

## Known gaps, deliberately deferred

- **A halted run cannot be forced through.** By design (CLAUDE.md: no
  skipping the halt). The consequence: a genuine mass sell-out or a supplier
  repricing > 50% must be split into smaller files or entered by adjustment.
  If that becomes routine toil, the answer is a reviewed, owner-only,
  audited acknowledgement — a deliberate decision, not a quiet setting.
- ~~Halt alerts are an event and a log warning~~ — M7 also emails
  `STORE_ALERT_EMAIL` (see [orders.md](orders.md#email)). The alert follows
  the committed event, so a crash between the two can lose one email; the run
  is still visible in the admin.
- **M7 added a `RESTOCK` ledger reason**: a staff cancellation puts the units
  of its cancelled shipments back, never more than the order's `SALE` rows
  took at that warehouse. Like `SALE`, a `RESTOCK` row must name its order
  (CHECK `inventory_ledger_entries_order_rows_have_order`).
- **Upload only; no scheduled pull.** ADR 0002 defers SFTP/URL pull to v2.
  The v1 exit criterion ("both suppliers syncing daily with zero manual
  spreadsheet work") will need at least a scheduled URL fetch before launch.
- **CSV only, no XLSX** — XLSX parsing would be a new dependency; suppliers
  export CSV today.
- ~~Reservations are written by no one~~ — M5 writes `reserved` through
  `inventory-reservations.ts` ([cart-checkout.md](cart-checkout.md)).
- **No storefront endpoint yet.** `AvailabilityService.forVariants` is ready;
  the page (M8) and feed (M9) call it.
