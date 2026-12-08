# M3 — Catalog

Status: complete. Images are documented separately in [media.md](media.md);
tables in [data-model.md](data-model.md).

Products, option types, variants, handles, image placement, and a two-phase
CSV import/export. Every write follows the shape M2 set with
`updateVariantPrice`: **permission → transaction → audit entry → domain
event**.

## Shape

| Concern                   | Where                                                   | Note                                                |
| ------------------------- | ------------------------------------------------------- | --------------------------------------------------- |
| Handles                   | `packages/shared/src/catalog/slug.ts`                   | `slugify` + `uniqueSlug` (`-2`, `-3`, … fills gaps) |
| Option matrix, margin     | `packages/shared/src/catalog/variants.ts`               | `generateCombinations`, `combinationKey`, margin    |
| Request schemas           | `packages/shared/src/schemas/catalog.ts`                | zod; prices must be integers                        |
| Product + variant writes  | `apps/api/src/catalog/products.service.ts`              |                                                     |
| Single-variant edits      | `apps/api/src/catalog/catalog.service.ts`               | price (M2) and other variant fields                 |
| Image placement and order | `apps/api/src/catalog/product-images.service.ts`        | bytes live in `MediaService`                        |
| CSV import / export       | `apps/api/src/catalog/import.service.ts`                | analysis and apply run in the worker                |
| Queue producer / worker   | `apps/api/src/common/queue.service.ts`, `src/worker.ts` | 3 attempts, exponential backoff, concurrency 1      |

## Endpoints

| Method | Route                                       | Permission       | Notes                                          |
| ------ | ------------------------------------------- | ---------------- | ---------------------------------------------- |
| GET    | `/api/v1/products`                          | `product:read`   | Paginated; fixed query count (see below)       |
| GET    | `/api/v1/products/:id`                      | `product:read`   | Includes computed margin                       |
| POST   | `/api/v1/products`                          | `product:write`  | Product, option types and variants in one call |
| PATCH  | `/api/v1/products/:id`                      | `product:write`  | Going `ACTIVE` stamps `published_at`           |
| DELETE | `/api/v1/products/:id`                      | `product:delete` | 204                                            |
| POST   | `/api/v1/products/:id/images`               | `product:write`  | Attach a media asset, optionally to a variant  |
| DELETE | `/api/v1/products/:id/images/:mediaAssetId` | `product:write`  | Detach only; the asset stays in the library    |
| PATCH  | `/api/v1/products/:id/images/order`         | `product:write`  | Rewrites positions in one transaction          |
| GET    | `/api/v1/variants/:id`                      | `product:read`   |                                                |
| PATCH  | `/api/v1/variants/:id`                      | `product:write`  |                                                |
| PATCH  | `/api/v1/variants/:id/price`                | `product:write`  | The M2 slice                                   |
| GET    | `/api/v1/imports`                           | `product:read`   | Recent runs                                    |
| GET    | `/api/v1/imports/export.csv`                | `product:read`   | Same columns the importer accepts              |
| GET    | `/api/v1/imports/:id`                       | `product:read`   | Status and per-row report                      |
| POST   | `/api/v1/imports`                           | `product:write`  | Multipart `file`, max 20 MB; queues analysis   |
| POST   | `/api/v1/imports/:id/apply`                 | `product:write`  | Only from `PREVIEW_READY`; queues the write    |

## Rules the service enforces

- **SKUs are unique** across the catalog and within one request. Checked
  before the write, so the caller gets a 400 that names the SKU rather than a
  database constraint error.
- **A variant carries exactly one value per option type, in declared order**,
  and each value must be one the option type declares. Otherwise a product
  could hold variants no option picker can select. The check compares
  `combinationKey(values)` against the keys `generateCombinations` produces. It
  must use the same function: a hand-rolled `join('')` once rejected every
  product with two or more option types (regression test in `products.test.ts`).
- **At most 250 variants per product** (`MAX_VARIANTS_PER_PRODUCT`).
- **Handles stay unique.** A title or requested handle that is taken gets the
  first free `-N` suffix.
- **Every variant gets an inventory item at creation**, so M4 never has to
  backfill stock rows.
- **Prices are integer minor units at the boundary.** `199.99` is a 400, not a
  rounded price.
- **Margin is computed on read**, never stored, so it can't go stale when a
  price or cost changes.

## CSV import: analyze, then apply

```
POST /imports ──► store CSV in S3 ──► queue imports.analyze ──► worker diffs every row
                                                                 │
                     status PREVIEW_READY, report per row ◄──────┘   (writes nothing to the catalog)
                                  │
POST /imports/:id/apply ──► queue imports.apply ──► worker re-diffs, then writes ──► APPLIED
```

Statuses: `ANALYZING → PREVIEW_READY → APPLYING → APPLIED`, or `FAILED` with a
`failure_note`.

- **Columns.** Required: `sku`, `title`, `price_minor`. Optional: `handle`,
  `status`, `compare_at_minor`, `cost_minor`, `barcode`, `gtin`, `mpn`,
  `weight_grams`. Headers are trimmed and lower-cased.
- **Every row is validated with `importRowSchema`** (`packages/shared`). A
  decimal or negative value in any numeric column, or an unknown `status`, is
  an error row. A blank optional cell means "leave as is", never "clear".
- **A missing required column fails the whole run.** A bad row does not: it
  becomes an `error` row in the report and is skipped on apply. One bad row in
  five thousand shouldn't discard the other 4,999.
- **A decimal price is an error row.** `19.99` in `price_minor` almost always
  means someone exported dollars.
- **Rows are matched by SKU.** A known SKU updates that variant; an unknown one
  creates a product.
- **Apply re-reads and re-diffs** instead of trusting the stored report,
  because the catalog may have changed between preview and apply.
- **Whoever confirms the apply is the audited actor**, even though a worker
  does the writing. The job carries only their id; the worker reloads them
  and uses their _current_ role, refusing a deactivated admin.
- **Each written row is audited and announced like an API edit**
  (`product.created`, `variant.updated`, `variant.price_changed`,
  `product.updated`), in its own transaction. Rows with no change are
  reported as `unchanged` and not written.
- **An import is applied at most once**: confirming is a compare-and-set
  from `PREVIEW_READY`, and the worker only applies a run in `APPLYING`.
- **The export is formula-safe**: text cells starting with `=`, `+`, `-` or
  `@` get a leading `'`, which the importer strips again.

This is the same dry-run-then-commit discipline M4's supplier sync requires,
built here first on a lower-stakes input.

## Domain events

| Event                    | Emitted when          | Payload                                     |
| ------------------------ | --------------------- | ------------------------------------------- |
| `product.created`        | create                | `productId`, `handle`, `variantCount`       |
| `product.updated`        | any field change      | `productId`, `handle`, `changed[]`          |
| `product.status_changed` | status moves          | `productId`, `from`, `to`                   |
| `product.deleted`        | delete                | `productId`, `handle`                       |
| `variant.updated`        | variant fields change | `variantId`, `sku`, `changed[]`             |
| `variant.price_changed`  | price change (M2)     | before/after minor units, currency          |
| `import.analyzed`        | dry run finished      | `importRunId`, `totalRows`, `errorCount`    |
| `import.applied`         | apply finished        | `importRunId`, `createCount`, `updateCount` |

## Properties, and the test that holds each one

| Property                                                              | Test                                    |
| --------------------------------------------------------------------- | --------------------------------------- |
| Create writes an audit row and emits `product.created`                | `apps/api/src/catalog/products.test.ts` |
| Every variant of an option matrix gets an inventory item              | `products.test.ts`                      |
| Two-option products are accepted; values out of order are refused     | `products.test.ts`                      |
| Duplicate SKU (in the catalog or in one request) is refused           | `products.test.ts`                      |
| An undeclared option value is refused                                 | `products.test.ts`                      |
| A non-integer price is refused at the boundary                        | `products.test.ts`                      |
| Publishing stamps `published_at` and emits `status_changed`           | `products.test.ts`                      |
| Renaming into a taken handle gets a `-2` suffix                       | `products.test.ts`                      |
| A role without `product:write` is refused and no audit row is written | `products.test.ts`                      |
| The admin list issues the same query count for 2 products as for 8    | `products.test.ts`                      |
| An import dry run writes nothing to the catalog                       | `apps/api/src/catalog/import.test.ts`   |
| A decimal price is an error row; the other rows survive               | `import.test.ts`                        |
| A missing required column fails the run with a note                   | `import.test.ts`                        |
| Apply creates and updates, skips error rows, and audits the run       | `import.test.ts`                        |
| A run that isn't preview-ready can't be applied                       | `import.test.ts`                        |
| Export columns round-trip into the importer                           | `import.test.ts`                        |
| Slug rules, combination generation, margin maths                      | `packages/shared/src/catalog/*.test.ts` |

## Manual verification

Start infrastructure, the API and the worker (two terminals):

```bash
docker compose up -d
pnpm --filter @pgautohub/db exec prisma migrate deploy
pnpm --filter @pgautohub/api dev
```

The worker runs from the build: NestJS decorators need compiling, so
`src/worker.ts` can't be run directly.

```bash
pnpm --filter @pgautohub/api build && pnpm --filter @pgautohub/api exec node dist/worker.js
```

Sign in as in [auth.md](auth.md#manual-verification), then create a product
with two option types:

```bash
curl -b jar.txt -X POST http://localhost:4000/api/v1/products -H "content-type: application/json" -d "{\"title\":\"Demo Wheel\",\"status\":\"DRAFT\",\"optionTypes\":[{\"name\":\"Size\",\"values\":[\"18\",\"20\"]},{\"name\":\"Finish\",\"values\":[\"Matte\",\"Gloss\"]}],\"variants\":[{\"sku\":\"DEMO-18-M\",\"priceMinor\":20000,\"optionValues\":[\"18\",\"Matte\"]},{\"sku\":\"DEMO-20-G\",\"priceMinor\":22500,\"optionValues\":[\"20\",\"Gloss\"]}]}"
```

Export the catalog, edit a price in the file, and import it back:

```bash
curl -b jar.txt -o catalog.csv http://localhost:4000/api/v1/imports/export.csv
```

```bash
curl -b jar.txt -F "file=@catalog.csv" http://localhost:4000/api/v1/imports
```

Read the run until it says `PREVIEW_READY`, check the report, then apply:

```bash
curl -b jar.txt http://localhost:4000/api/v1/imports/<RUN_ID>
```

```bash
curl -b jar.txt -X POST http://localhost:4000/api/v1/imports/<RUN_ID>/apply
```

## Known gaps, deliberately deferred

- **The import can't set option types.** A CSV row creates a single-variant
  product. Multi-option products are created through the API or the admin.
- **No hard row limit on imports**, only the 20 MB file cap. Rows are diffed in
  the worker, so a large file is slow rather than harmful.
- **Product delete is a hard delete.** Orders (M5+) will snapshot line items,
  so history won't depend on the product row. Revisit if that changes.

## Product editor additions (Session 16, 2026-12-07)

Products gained `description_html` (sanitized on write; `description` is now
derived plain text, and a plain `description` sent alone clears the HTML),
`product_type` and `vendor` (migration `product_editor`, length CHECKs).
Tags and manual collections are set with the product. Variants and option
types can be added, renamed and removed after creation, and a variant can
have its own image. Routes, rules and tests: [admin-ui.md](admin-ui.md).
Events: new `variant.created` and `variant.deleted` (availability refresh and
the GMC feed listen to them); option and image changes emit `product.updated`.
