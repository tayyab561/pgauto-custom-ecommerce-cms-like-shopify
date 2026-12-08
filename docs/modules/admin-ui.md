# Admin UI — part 1 (sign-in, product editor, shipping rates)

Session 16 (2026-12-07). The first working screens of `apps/admin`, on the stack
ADR 0001 fixes: Next.js + Refine (headless core) + shadcn/ui-style components
on Tailwind v4. Later parts add orders, inventory and supplier sync, discounts,
the GMC feed runs, admin users and 2FA setup.

## What is built

| Screen                                                                                                                  | Route                                        | Permission (API enforces it; the UI only hides)                               |
| ----------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- | ----------------------------------------------------------------------------- |
| Sign-in, with the 2FA code step                                                                                         | `/login`                                     | —                                                                             |
| Product list: thumbnail, available units, type, vendor, brand; search (title, handle, SKU), status filter, sort, paging | `/products`                                  | `product:read` (stock column needs `inventory:read`)                          |
| New product: same layout as edit, up to 3 option types, variant matrix, sets-of-4 rule                                  | `/products/new`                              | `product:write`                                                               |
| Edit product (Shopify-style, below)                                                                                     | `/products/:id`                              | read: `product:read`, save: `product:write`, delete product: `product:delete` |
| Shipping rates (warns when no rate is active: checkout can't finish)                                                    | `/shipping-rates`                            | `settings:read`                                                               |
| New / edit / delete a rate (FLAT, PRICE range, WEIGHT range, free-over)                                                 | `/shipping-rates/new`, `/shipping-rates/:id` | `settings:write` (OWNER only)                                                 |

### The product editor (added after the owner compared it with Shopify)

Two columns. Left: title and a **rich-text description** (toolbar: paragraph,
h2, h3, bold, italic, underline, lists, link; or edit the HTML), **media**,
**variants**, and the **search engine listing** with a Google-style preview.
Right: status and publish time, **organization** (type, vendor, brand,
categories, manual collections, tags) and the quantity rule. A sticky bar
shows unsaved product changes; media and variant edits save on their own.

- **Media:** upload by button or drop (JPEG, PNG, WebP, AVIF, GIF, 25 MB),
  reorder (the first is the main image), alt text, remove (detach; the orphan
  job deletes unused files). New images show "Processing" until the worker
  has made the resized copies; the page checks back every 3 s.
- **Variants:** a table with SKU, price and compare-at edited inline and one
  "Save N changes"; a filter when there are more than 8; per variant a panel
  with every field (cost and margin, weight, length/width/height in mm,
  barcode, GTIN, MPN), its image, and **stock by location** (on hand, held,
  available) with "Adjust" = set the on-hand count with a reason, written to
  the ledger (`inventory:write`). Add a variant (pick an option value or type
  a new one), delete one (refused while it has stock or holds).
- **Options:** add (max 3; existing variants get a value you name), rename,
  remove (only if the variants stay distinct), rename a value.

API added for the editor (all `product:write` unless noted, each audited and
emitting a domain event; tests in `apps/api/src/catalog/product-editor.test.ts`):

| Method                | Route                                        | Notes                                                                                                        |
| --------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| PATCH                 | `/products/:id`                              | now also `descriptionHtml` (sanitized, plain text derived), `productType`, `vendor`, `tags`, `collectionIds` |
| POST                  | `/products/:id/variants`                     | 409 `VARIANT_EXISTS` / `SKU_TAKEN`                                                                           |
| DELETE                | `/variants/:id`                              | 409 `LAST_VARIANT` / `VARIANT_HAS_STOCK`                                                                     |
| PUT                   | `/variants/:id/image`                        | `{ mediaAssetId \| null }`, an image of the same product                                                     |
| POST / PATCH / DELETE | `/products/:id/option-types[/:optionTypeId]` | 409 `OPTION_EXISTS` / `OPTION_IN_USE`                                                                        |
| PATCH                 | `/products/:id/option-values/:optionValueId` | 409 `OPTION_VALUE_EXISTS`                                                                                    |
| GET                   | `/collections`                               | `product:read`; smart ones listed, can't be picked                                                           |
| GET                   | `/inventory/locations`                       | `inventory:read`; active locations                                                                           |
| GET                   | `/inventory/levels?productId=`               | new filter                                                                                                   |

Rich text: `apps/api/src/catalog/rich-text.ts` (sanitize-html, an allowlist of
tags; links http/https/mailto only, `rel="noopener noreferrer"`). The
storefront renders the stored, sanitized HTML; the CSP is the second line.
Saving manual collections never removes the product from smart collections.
Migration `product_editor`: `products.description_html`, `product_type`,
`vendor` with length CHECKs and indexes (still 49 tables).

New API routes (read-only, for the product form's pickers):
`GET /api/v1/brands` and `GET /api/v1/categories` (`product:read`), one query
each, `{ items }`. Categories come in materialized-path order, parents first.
Brands and categories are still written by the CSV import and the seed.

## How it fits together

- **Same origin.** The browser calls `/api/v1/...` on the admin host. In
  production the Caddy edge sends that path to the API before Next sees it
  (`deploy/edge/sites`); in `next dev` a rewrite to `API_URL` does the same.
  The admin session cookie stays first-party (`sameSite=lax`), no CORS.
- **Session.** Only the API's httpOnly cookie. `authProvider.check` and
  `getIdentity` ask `GET /auth/admin/me`; any 401 logs out and returns to
  `/login?to=<page>`. The `to` path is honoured only if it is same-origin
  (`safeRedirectPath`), so a crafted link can't bounce an admin elsewhere.
  Wrong email and wrong password show the same message.
- **Access control.** `lib/access.ts` maps each screen and action to a
  permission from the shared role matrix (`@pgautohub/shared/browser` now
  exports `auth/permissions` and `schemas/catalog`). Unknown resources and
  actions are denied. A test checks it against the matrix for every role.
- **Validation and money.** Forms validate with the API's own zod schemas
  before sending, and show the API's field errors keyed the same way
  (`variants.0.sku`). Dollars are typed and converted with
  `parseDecimalToMinor` / `toDecimalString`: no float, more than two decimals
  is an error, never a rounding. Product updates send every field, so a PATCH
  never leaves a stale value (hardening pass 2, #1).
- **CSP.** Per-request nonce (`middleware.ts`, `lib/csp.ts`) like the
  storefront, but stricter: no third-party script, frame or connection at all
  (an XSS in the admin is a store takeover). Plus `X-Frame-Options: DENY`,
  `noindex`, `Cache-Control: private, no-store`, `Referrer-Policy: same-origin`.
- **Refine telemetry is off** (`disableTelemetry`): Refine reports usage by default.

## Dependencies added (apps/admin only)

Refine core, nextjs-router and react-table (ADR 0001); TanStack Table v8
(react-table 6 needs v8, not v9); the shadcn/ui building blocks — Radix slot
and label, class-variance-authority, clsx, tailwind-merge, lucide-react;
Tailwind v4 with its PostCSS plugin. Native `<select>` is used instead of a
Radix select, and there is no toast library: messages are inline.

API dependency added: `sanitize-html` (+ `@types/sanitize-html`). Safely
parsing and allowlisting HTML can't be done with the standard library; a
regex "sanitizer" is a known XSS source. The rich-text editor itself has no
dependency (contentEditable + the browser's editing commands).

## Tests

72 admin unit tests (Vitest, node): API error mapping (field errors, fixed
wording for 401/403/429, nothing from a 500 body), the access matrix for every
role, the auth provider (password, 2FA step, unknown role refused, 401 logs
out but 403 doesn't, safe redirects), data-provider routes (PATCH vs PUT,
encoded ids, no guessed URLs), form conversion (cents, nulls, option matrix,
round-trips, rich-text emptiness and plain-text import, tags, search
preview, inline variant edits, new-variant option values, multipart upload)
and the CSP. 23 API tests for the editor routes and 7 for the sanitizer;
6 API tests for brands and categories (order,
fields, every role can read, 401 signed out, constant query count).

## Verified in the browser (2026-12-07)

Signed out only: `/products` redirects to `/login?to=/products`; a wrong
sign-in shows "Email or password is incorrect."; the nonce CSP is on the page
with no violations; every proxied admin route answers 401 without a session.
There was no admin in the dev database, so one was created
(`owner@pgautohub.test`, password in the git-ignored `.env` as
`DEV_ADMIN_PASSWORD`).

Signed in (owner, Chrome), on a draft "QA editor test (delete me)" product:
the list shows available units, type, vendor and brand; the editor loads the
formatted description; typing a list item, adding tags (merged
case-insensitively) and ticking a collection saves as sanitized HTML plus
derived text (links get `rel="noopener noreferrer"`); an inline price and
compare-at edit saves as cents; adding a variant with a new dye colour adds
the value; "Adjust" set FL to 8 on hand; deleting that variant was refused
with the stock message, and deleting one with no stock removed it and its
unused value; an uploaded PNG was stored, attached and resized by the worker
(READY) and set as a variant's image. In dev the thumbnails show broken
because MinIO refuses anonymous reads of `derivatives/` (storefront.md);
the admin also shows `https://your-store` in the search preview unless
`STOREFRONT_URL` is set for the admin dev server (it reads only its own env).

## Not built yet

Fitment (Make/Model/Year, wheel specs) and Google product category /
attributes (their own module next), a media library browser (pick an image
already uploaded), bulk editing across products, brand, category and
collection management, inventory, orders, suppliers, discounts, feed runs,
admin users, 2FA enrolment, audit log. No CSRF token yet (same as the API:
`sameSite=lax` + JSON-only mutations).

## Dev notes

- Run with Node 26: `node --no-experimental-strip-types node_modules/next/dist/bin/next dev -p 3001`
  from `apps/admin` (or use Node 24 LTS).
