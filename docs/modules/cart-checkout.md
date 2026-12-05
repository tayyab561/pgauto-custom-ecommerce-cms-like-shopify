# M5 — Cart + Checkout

Status: complete. Scope per [ADR 0002](../decisions/0002-scope.md): quantity
rules (min 4 / step 4), reservations, idempotent order creation, resumable
checkout, rule-based shipping, tax behind a seam for Stripe Tax. Flow:
[architecture.md](../architecture.md#data-flow-browse--cart--checkout--payment--fulfillment).

Guest and customer carts priced only from `AvailabilityService`, a checkout
that holds stock with row-locked reservations, and order placement that
produces exactly one `PENDING` order per checkout however often it is
submitted. Payment (M6) picks up from the `PENDING` order and its held stock.

## Shape

| Concern                         | Where                                                 | Note                                                            |
| ------------------------------- | ----------------------------------------------------- | --------------------------------------------------------------- |
| Quantity rule, shipping, totals | `packages/shared/src/checkout/rules.ts`               | pure; `quantityRuleViolation`, `shippingOptions`, `orderTotals` |
| Route schemas                   | `packages/shared/src/schemas/checkout.ts`             | all `.strict()`: a client price or total is a 400               |
| Availability with a minimum     | `packages/shared/src/inventory/availability.ts`       | `< min_quantity` sellable units = `OUT_OF_STOCK`                |
| Pricing a cart                  | `apps/api/src/checkout/cart-pricing.ts`               | snapshot price/status/rule only; own held units added back      |
| Carts, ownership, merge         | `apps/api/src/checkout/cart.service.ts`               | no route takes a cart id                                        |
| Checkout, orders, expiry        | `apps/api/src/checkout/checkout.service.ts`           | start / update / placeOrder / expireReservations                |
| The only writer of `reserved`   | `apps/api/src/inventory/inventory-reservations.ts`    | lock reservations → lock levels in id order → update, one tx    |
| Shipping rates (admin)          | `apps/api/src/checkout/shipping-rates.service.ts`     | `settings:write`, audited                                       |
| Tax seam                        | `apps/api/src/checkout/tax.ts`                        | `TaxCalculator`; `none` in dev/test, refused in production      |
| Who is shopping                 | `apps/api/src/checkout/shopper.ts`                    | optional customer session + `pgah_cart` guest token             |
| Constraints                     | migration `20261205150000_cart_checkout_reservations` | CHECKs on quantities, amounts, reservation state                |

New tables: `checkouts`, `inventory_reservations`, `shipping_rates` (41 in
all). `products` gained `min_order_quantity` / `order_quantity_step`,
`variant_availability` gained `min_quantity` / `quantity_step`, `orders`
gained `shipping_method`, `tax_provider`, `tax_reference`; `cart_status`
gained `MERGED`. ER diagram: [data-model.md](data-model.md).

## Endpoints

Shopper routes resolve the shopper from the `pgah_customer` session cookie
(optional) and the `pgah_cart` guest cookie. Neither is required.

| Method | Route                                    | Who               | Notes                                                                    |
| ------ | ---------------------------------------- | ----------------- | ------------------------------------------------------------------------ |
| GET    | `/api/v1/carts/current`                  | shopper           | `{ cart: null }` when there is none; merges a guest cart on sign-in      |
| POST   | `/api/v1/carts/current/lines`            | shopper           | `{variantId, quantity}` — adds to the line; creates the cart + cookie    |
| PUT    | `/api/v1/carts/current/lines/:variantId` | shopper           | `{quantity}` — sets the line                                             |
| DELETE | `/api/v1/carts/current/lines/:variantId` | shopper           |                                                                          |
| POST   | `/api/v1/checkouts`                      | shopper           | start or resume for the current cart; holds stock (409 `OUT_OF_STOCK`)   |
| GET    | `/api/v1/checkouts/:id`                  | owner of the cart | lines, shipping options, totals, hold expiry; 404 for anyone else        |
| PATCH  | `/api/v1/checkouts/:id`                  | owner of the cart | `{email?, shippingAddress?, billingAddress?, shippingRateId?}`; re-holds |
| POST   | `/api/v1/checkouts/:id/orders`           | owner of the cart | `Idempotency-Key` header + `{expectedTotalMinor}`; 201 new / 200 replay  |
| GET    | `/api/v1/carts`                          | `customer:read`   | captured carts (abandoned-cart flows are v2)                             |
| GET    | `/api/v1/shipping-rates`                 | `settings:read`   |                                                                          |
| POST   | `/api/v1/shipping-rates`                 | `settings:write`  | `shippingRateSchema`, discriminated by `kind`                            |
| PUT    | `/api/v1/shipping-rates/:id`             | `settings:write`  | full replacement                                                         |
| DELETE | `/api/v1/shipping-rates/:id`             | `settings:write`  | checkouts that chose it fall back to "choose a rate"                     |

Errors a storefront acts on carry a `code`: `QUANTITY_RULE` (422),
`UNAVAILABLE` / `OUT_OF_STOCK` / `INSUFFICIENT_STOCK` (409), `CART_PROBLEMS`
(409, with the offending lines), `CHECKOUT_INCOMPLETE` (422, with `missing`),
`TOTAL_CHANGED` (409, with the server's `totalMinor`), `CART_CHANGED` (409),
`CHECKOUT_COMPLETED` (409, with `orderId`). Order placement is rate-limited
(30 per 10 minutes per IP).

## Quantity rules

A product carries `min_order_quantity` and `order_quantity_step` (default
1 / 1; the seed sets every wheel to 4 / 4). Valid quantities are min,
min + step, min + 2·step… up to 100 per line. Admins set them through the
product routes (`minOrderQuantity`, `orderQuantityStep`).

The refresh job copies the rule into `variant_availability`, and
`deriveAvailability` treats fewer sellable units than the minimum as
`OUT_OF_STOCK`. So the product page, the GMC feed and the cart read the rule
from the same row as the price and can't disagree — the feed never
advertises three wheels that the cart would refuse to sell.

## Carts and ownership

- A **guest** cart is found by the `pgah_cart` cookie: 256 random bits,
  httpOnly, `sameSite=lax`, 30 days. A token opens a cart only while that cart
  belongs to no customer.
- A **customer** cart is found by the session, never by token. A leaked or
  guessed token can't open a signed-in customer's cart.
- **Merge on sign-in**, lazily, on the customer's next cart or checkout
  request: a guest cart is claimed if the customer has none, otherwise its
  lines are summed into theirs (capped at 100) and it becomes `MERGED`. The
  response clears the guest cookie.
- No cart route takes a cart id. Checkout routes take a checkout id and
  answer 404 — never 403 — unless the shopper owns its cart.
- A line remembers the price it was added at (`addedAtPriceMinor`); totals
  always use the current snapshot price, and the view flags `priceChanged`.
- Every write locks the cart row first, so concurrent edits of one cart and
  checkout operations on it serialize. A change to a cart with an open
  checkout gives that checkout's held stock back.

## Checkout: start, resume, place

```
cart ──POST /checkouts──► OPEN (stock held 15 min) ──PATCH──► OPEN (hold extended or re-taken)
                              │                                     │
                              └────────── POST /orders (Idempotency-Key) ──► COMPLETED + PENDING order
                                                                              (stock held 60 min for payment)
```

1. **Start** creates the checkout (one per cart; a signed-in customer's email
   is filled in) and holds stock. Starting again resumes the same checkout.
2. **Update** saves the fields, then re-holds stock in a second transaction:
   an address is worth keeping even when the stock is gone, and the view says
   why the order can't be placed. Holds that lapsed but weren't swept yet are
   simply extended; swept ones are taken again.
3. **Place** (Idempotency-Key required, 16–100 chars):
   1. a replayed key returns the order it created (200, `replayed: true`);
   2. outside any transaction, quote: lines + snapshot prices, shipping rules,
      **tax** (the calculator may call Stripe in M6 — never under row locks);
   3. the server's total must equal `expectedTotalMinor`, else 409
      `TOTAL_CHANGED` with the current total;
   4. one transaction: lock cart → lock checkout (a concurrent request with
      the same key waits here, then replays) → re-price and compare with the
      quote (`CART_CHANGED` if anything moved) → hold stock (extend, or
      re-reserve; `OUT_OF_STOCK` if gone) → write the order and its line
      snapshots → hand the reservations to the order for 60 minutes →
      checkout `COMPLETED`, cart `CONVERTED`;
   5. `order.created` after commit.

The stored key is `<checkout id>:<client key>` (still `orders.idempotency_key`
unique): two shoppers' keys can never collide, and one checkout yields one
order however many keys it is sent with (a second key gets 409
`CHECKOUT_COMPLETED`).

The client never supplies a price, total, tax, shipping amount or customer:
every shopper schema is strict, lines come from the cart, prices from the
snapshot, shipping from the rate rules, tax from the calculator.

## Reservations

`inventory_reservations` holds units at one level for one checkout (and its
order once placed). `inventory_levels.reserved` = Σ quantity of the level's
`ACTIVE` rows, always — both change in one transaction in
`inventory-reservations.ts`, the only file allowed to write `reserved` (and
which never writes `on_hand`).

**No oversell.** Reserving locks the checkout's existing reservations, then
every level it touches in **one statement, in id order**. Two checkouts
racing for the last set therefore take level locks in the same order; the
second waits for the first to commit and then sees what it reserved.
Availability under lock is `on_hand − reserved` from the locked rows, not the
snapshot (which lags by design). The snapshot is still the soft check that
tells a shopper early; the lock is the hard one.

**Allocation**, per line: the warehouse that can ship the whole line on its
own (most available first — one box from one place), else greedily across
warehouses. Inactive locations are never used. Untracked variants sell
without a reservation.

**Your own hold counts for you.** Once a shopper holds the last set, the
snapshot (after refresh) says `OUT_OF_STOCK` to everyone — page, feed, other
carts. Pricing adds the checkout's own held units back (`withHeld`), so the
holder can still finish.

**Expiry** (`inventory.release-expired-reservations`, every minute):

- checkout holds past `expires_at` (15 min after the last checkout write) are
  released, oldest first, 500 per transaction, `FOR UPDATE SKIP LOCKED` so a
  checkout working right now keeps its rows;
- `PENDING` orders unpaid 60 minutes after placement are `CANCELLED`, their
  reservations released in the same transaction (`order.cancelled`).

Every reserve and release emits `inventory.reserved` / `inventory.released`;
the availability refresh listener binds to both, so the snapshot follows.

## Shipping

Rule-based (ADR 0002: dropship, no carrier quoting). A rate is `FLAT`,
`PRICE` (subtotal band, min-inclusive / max-exclusive) or `WEIGHT` (weight
band), with an optional `free_over_minor` threshold on any kind. A cart sees
every active rate it qualifies for, cheapest first. If any line's weight is
unknown, weight rates don't apply (failing closed beats quoting a set of
wheels at the lightest band). The seed creates Standard ($9.99, free over
$99) and Expedited ($29.99).

Rates are evaluated per checkout request rather than materialized: the
answer depends on that cart's subtotal and weight, and the input is a
handful of rows in one indexed query. CLAUDE.md's "no live rule evaluation in
hot paths" is about catalog-wide rules on browse paths; this is neither.

## Tax: the seam, not the calculation

ADR 0002 says Stripe Tax, bought not built. The calculator landed with
payments in **M6** (`TAX_PROVIDER=stripe`, see
[payments.md](payments.md#tax-stripe-tax)). M5 ships:

- `TaxCalculator` (`calculate({currency, lines, shipping, shipTo}) →
{tax, provider, reference}`), called outside transactions;
- `TAX_PROVIDER=none`: zero tax, for development and tests. **The API refuses
  to start with it when `NODE_ENV=production`.**
- `orders.tax_provider` / `tax_reference` record which calculator priced an
  order.

## Domain events

| Event                                   | When                                                                          |
| --------------------------------------- | ----------------------------------------------------------------------------- |
| `cart.created`                          | a cart was created                                                            |
| `cart.line_changed`                     | a line was added, changed or removed                                          |
| `cart.merged`                           | a guest cart was merged into a customer's                                     |
| `checkout.started`                      | the first start for a cart                                                    |
| `checkout.updated`                      | fields saved                                                                  |
| `inventory.reserved`                    | units newly held for a checkout                                               |
| `inventory.released`                    | units given back (`cart_changed`, `expired`, `rereserved`, `order_cancelled`) |
| `order.created`                         | an order was placed                                                           |
| `order.cancelled`                       | an unpaid order passed its payment window                                     |
| `shipping_rate.created/updated/deleted` | admin rate changes (also audited)                                             |

Shopper actions are not written to `audit_logs`, as with customer logins
(they are not admin actions); the order row and events are their record.

## Properties, and the test that holds each one

All in `apps/api/src/checkout/checkout.test.ts` unless noted.

| Property                                                                                       | Test                                                              |
| ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Cart prices come from the snapshot only; a catalog price change shows only after a refresh     | `cart: prices and stock come only from the availability snapshot` |
| A never-refreshed variant can't be added (fails closed, never $0); out-of-stock refused        | same                                                              |
| **Quantity rule**: 4 and 8 accepted; 1, 3, 6, 10 refused with 422                              | `cart: quantity rules`                                            |
| A wheel with fewer than one set left is `OUT_OF_STOCK` for page, feed and cart                 | `cart: quantity rules`, `availability.test.ts`                    |
| The rule is set on the product, carried by refresh, kept by unrelated edits                    | `catalog → snapshot`                                              |
| **Tampered input**: client prices, totals, ids, fractional/negative/huge quantities → 400      | `cart: tampered input is refused at the boundary`                 |
| **Tampered total**: a wrong `expectedTotalMinor` → 409, no order written                       | `placing an order`                                                |
| A price change after the shopper saw the total → 409 `TOTAL_CHANGED`                           | `placing an order`                                                |
| **Ownership**: guest tokens open only guest carts; B can't read/patch/order A's checkout (404) | `cart ownership`                                                  |
| A guest can't reach another guest's checkout; a guest cart merges into the customer's          | `cart ownership`                                                  |
| Starting checkout holds stock; `reserved` = Σ active reservations; resume doesn't double-hold  | `reservations`                                                    |
| One warehouse per line when possible; split only when needed                                   | `reservations`                                                    |
| **No oversell**: six shoppers race for one set — exactly one wins; the winner still completes  | `reservations`                                                    |
| **No oversell** at order time: a lapsed shopper re-reserving loses to the current holder       | `reservations`                                                    |
| Changing the cart releases the hold                                                            | `reservations`                                                    |
| **Expiry**: the sweep job releases lapsed holds; the checkout resumes and re-holds             | `reservations`                                                    |
| Unpaid orders are cancelled after the window and their stock released                          | `reservations`                                                    |
| **Idempotency**: a replayed key returns the same order; a second key → 409; one order row      | `placing an order`                                                |
| Four concurrent submits with one key → one order, all four get it                              | `placing an order`                                                |
| A missing or malformed `Idempotency-Key` → 400                                                 | `placing an order`                                                |
| **No N+1**: cart view, checkout view and admin cart list have constant query counts            | `query counts (no N+1)`                                           |
| **Authz**: STAFF can't manage rates; FULFILLMENT can't list carts; every rate change audited   | `admin: shipping rates and carts`                                 |
| Weight rates need a known weight; the free threshold zeroes a rate                             | `admin: …`, `packages/shared/src/checkout/rules.test.ts`          |
| `reserved` is written only by `inventory-reservations.ts`, which never writes `on_hand`        | `apps/api/src/inventory/inventory.test.ts`                        |
| Rule bands, totals, strict schemas, US addresses, empty expiry-job payload                     | `packages/shared/src/checkout/rules.test.ts`                      |

## Manual verification

```bash
docker compose up -d
pnpm --filter @pgautohub/db exec prisma migrate deploy
pnpm --filter @pgautohub/db seed          # resets dev data; wheels 4/4, two shipping rates
pnpm --filter @pgautohub/api build
node apps/api/dist/main.js                # API on :4000
node apps/api/dist/worker.js              # refreshes availability, sweeps expired holds
```

Pick a wheel variant id from the database (or the admin product routes), then:

```bash
curl -c jar -b jar -H 'content-type: application/json' \
  -d '{"variantId":"<id>","quantity":3}' http://localhost:4000/api/v1/carts/current/lines   # 422 QUANTITY_RULE
curl -c jar -b jar -H 'content-type: application/json' \
  -d '{"variantId":"<id>","quantity":4}' http://localhost:4000/api/v1/carts/current/lines
curl -c jar -b jar -X POST http://localhost:4000/api/v1/checkouts                        # holds 4
curl -c jar -b jar -X PATCH -H 'content-type: application/json' \
  -d '{"email":"a@b.test","shippingAddress":{"firstName":"A","lastName":"B","line1":"1 Main","city":"Austin","region":"TX","postalCode":"78701","countryCode":"US"},"shippingRateId":"<rate>"}' \
  http://localhost:4000/api/v1/checkouts/<checkout>
curl -c jar -b jar -H 'content-type: application/json' -H 'Idempotency-Key: 0f8fad5b-d9cb-469f-a165-70867728950e' \
  -d '{"expectedTotalMinor":<totalMinor from the PATCH>}' http://localhost:4000/api/v1/checkouts/<checkout>/orders
```

Sending the last request again returns the same order with 200.

## Decisions worth knowing

- **A checkout holds stock from the moment it starts**, not only at order
  time (architecture.md: "begin checkout → reserve inventory (TTL)"). Fifteen
  minutes, extended by every checkout write; sixty for an unpaid order.
- **Status problems are 409, rule problems 422.** Out of stock is the world
  changing; a quantity of 3 is the request being wrong.
- **One checkout, one order.** Idempotency keys are scoped to the checkout,
  so a key reused elsewhere is just a different request.
- **Cart merge is lazy** (on the next cart request after sign-in) rather than
  wired into the login endpoint: auth stays ignorant of carts, and a merge
  can never fail a login.
- **Guest checkout is supported.** Orders without an account carry
  `customer_id = NULL` and the checkout's email.

## Known gaps, deliberately deferred

- ~~Tax is zero until M6~~ — done in M6: Stripe Tax ([payments.md](payments.md)).
- ~~Payment and commit are M6~~ — done in M6: the webhook commits the
  reservations as a `SALE` (`on_hand` and `reserved` together); a late
  payment re-reserves, else refunds ([payments.md](payments.md#late-payment-decision)).
- ~~Discount codes~~ — done in M7 ([orders.md](orders.md#discount-codes)):
  `PATCH /checkouts/:id` takes `discountCode`; the view shows `discount`,
  `discountError` and `belowMinimum`; place order re-checks the code under
  its row lock and refuses totals under 50 cents (`TOTAL_BELOW_MINIMUM`).
- ~~No customer order history / order-status page~~ — done in M7.
- **US addresses only** (50 states + DC); the suppliers ship domestically.
- **An untracked variant's stock count is ignored in the cart's soft check**
  only when it is zero; a nonzero count on an untracked variant would cap the
  quantity. No untracked variant has levels today.
- ~~**Supplier sync and reservations both lock levels** in different
  orders~~ — fixed in hardening pass 2: sync apply and rollback now lock in
  id order too ([hardening-2.md](hardening-2.md)).
- Hardening pass 2 also added per-IP rate limits on cart and checkout routes,
  and a `taxError` field on the checkout view: a tax failure no longer
  returns 500 ([hardening-2.md](hardening-2.md)).
