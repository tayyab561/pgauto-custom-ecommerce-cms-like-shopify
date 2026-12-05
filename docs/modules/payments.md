# M6 — Payments (Stripe)

Status: complete. Scope per [ADR 0002](../decisions/0002-scope.md): a gateway
interface designed for a second provider, only Stripe implemented; tax =
Stripe Tax. Flow:
[architecture.md](../architecture.md#data-flow-browse--cart--checkout--payment--fulfillment).

M5 left a `PENDING` order holding its stock as reservations. M6 charges the
order's stored total through a Stripe PaymentIntent and, when Stripe's
signed webhook says the money arrived, turns the order `PAID` and its held
stock into a `SALE`, all in one transaction and exactly once.

## Shape

| Concern                       | Where                                               | Note                                                                   |
| ----------------------------- | --------------------------------------------------- | ---------------------------------------------------------------------- |
| The gateway seam              | `apps/api/src/payments/payment-gateway.ts`          | `PaymentGateway`, `GatewayEvent` union, errors; provider-neutral       |
| Stripe implementation         | `apps/api/src/payments/stripe-gateway.ts`           | PaymentIntents, refunds, cancel; signature check + zod-parsed webhooks |
| Gateway selection             | `apps/api/src/payments/payment-gateway.provider.ts` | keys from env; production refuses to start without them                |
| Payments, webhooks, reconcile | `apps/api/src/payments/payments.service.ts`         | create / handleWebhook / processEvent / reconcile / admin list + get   |
| Routes                        | `apps/api/src/payments/payments.controller.ts`      | shopper, webhook, admin                                                |
| Stripe Tax                    | `apps/api/src/checkout/stripe-tax.ts`               | behind M5's `TaxCalculator`; `TAX_PROVIDER=stripe`; 10-min Redis cache |
| Commit a hold (`reserved`)    | `apps/api/src/inventory/inventory-reservations.ts`  | `commitForOrder` — still the only writer of `reserved`                 |
| Record the sale (`on_hand`)   | `apps/api/src/inventory/inventory-ledger.ts`        | `recordSale` — `SALE` rows; still the only writer of `on_hand`         |
| Route schemas                 | `packages/shared/src/schemas/payments.ts`           | `createPaymentSchema` is a strict empty object                         |
| Constraints                   | migration `20261205200000_payments`                 | unique keys, CHECKs on commit time, SALE ↔ order, amounts, paid time   |

New table: `payment_webhook_events` (42 in all). `payments` gained a unique
`(gateway, gateway_payment_id)`; `orders` gained `paid_at` and
`tax_transaction_reference`; `inventory_reservations` gained `committed_at`;
`inventory_ledger_entries` gained `order_id` and the `SALE` reason. ER diagram:
[data-model.md](data-model.md).

**Dependency: `stripe`** (the official SDK). Justified against the standard
library in `stripe-gateway.ts`: it pins the API version, retries safely with
idempotency keys, types every object, and implements webhook signature
verification (timestamp tolerance, secret rotation, constant-time compare)
exactly as Stripe specifies — payment-security code a solo shop should not
own by hand.

## Endpoints

| Method | Route                           | Who               | Notes                                                                        |
| ------ | ------------------------------- | ----------------- | ---------------------------------------------------------------------------- |
| POST   | `/api/v1/checkouts/:id/payment` | owner of the cart | body `{}`; 200 `{payment, clientSecret}` for Stripe.js; same intent on retry |
| POST   | `/api/v1/webhooks/stripe`       | Stripe (signed)   | raw body + `Stripe-Signature`; 200 `{received, outcome}`; 400 bad signature  |
| GET    | `/api/v1/payments`              | `payment:read`    | `?status&orderId&page&perPage`; with order summary and refunds               |
| GET    | `/api/v1/payments/:id`          | `payment:read`    | with order, refunds, and the webhook events Stripe sent about it             |

`payment:read` is new: OWNER, ADMIN and STAFF (customer service) hold it;
FULFILLMENT does not — a warehouse role has no need for financial records.

Errors a storefront acts on carry a `code`: `ORDER_NOT_PLACED` (409),
`ORDER_ALREADY_PAID` (409), `ORDER_NOT_PAYABLE` (409: cancelled, or the
60-minute window has passed — place the order again), `PAYMENT_PROVIDER_ERROR`
(502). Payment creation is rate-limited (30 per 10 minutes per IP).

## Paying for an order

```
PENDING order ──POST /payment──► PaymentIntent (amount = orders.total_minor)
      │                                 │ shopper confirms with Stripe.js (3-D Secure if needed)
      │                                 ▼
      │                webhook payment_intent.succeeded (signed, exactly once)
      ▼                                 │
  one transaction: order PAID + paid_at, payment CAPTURED,
  reservations COMMITTED, reserved −n, on_hand −n (SALE ledger row per level)
      │
      └─ after commit: payment.succeeded, order.paid, inventory.changed (sale);
         reconcile job records the Stripe Tax transaction
```

1. **Create.** The route takes nothing but the checkout id. The service finds
   the order placed from that checkout (404 unless the shopper owns its cart),
   refuses a paid, cancelled or out-of-window order, and asks the gateway for
   an intent for **the order's stored total and currency**. The gateway call
   carries the idempotency key `order-payment:<order id>`, so a retry or a
   double click gets the same intent; `payments` is unique on the intent id,
   so it is one row. A gateway that answered with a different amount is a 500
   and no client secret is handed out. The client secret goes to the browser
   and is never logged or stored.
2. **Confirm.** Stripe.js confirms in the browser. Nothing in our API trusts
   the browser's word that it paid.
3. **Webhook.** Only Stripe's signed event moves money state (below).

## Webhooks: verified, then exactly once

`POST /api/v1/webhooks/:gateway` has no session. The app is created with
`rawBody: true`, and the gateway verifies the `Stripe-Signature` HMAC over the
**exact bytes received** (5-minute timestamp tolerance, so an old signed body
replayed later fails), then parses the event with zod schemas that accept only
the fields we act on. A bad, missing, foreign or stale signature is a 400 and
nothing is recorded. A verified event of a type we handle but with the wrong
shape is also a 400 (Stripe retries; the log says why) — never a
half-understood state change. Types we don't act on are acknowledged.

**Exactly once.** Each event inserts its `(gateway, event_id)` row into
`payment_webhook_events` **in the same transaction as its effect**
(`INSERT … ON CONFLICT DO NOTHING`). A replay finds the row and returns
`outcome: replayed` with no change. A concurrent duplicate blocks on the
unique index until the first transaction ends; if it committed, the duplicate
inserts nothing. Beneath that, every effect is guarded by state under row
locks (order, then payment): only a `PENDING` order becomes `PAID`, only an
uncaptured payment is captured. So two _different_ events for one payment
can't sell the stock twice either (`outcome: already_processed`).

| Event                              | Effect                                                                                                      | Outcome                     |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------- | --------------------------- |
| `payment_intent.succeeded`         | order `PENDING` → `PAID`, stock committed as a SALE                                                         | `paid`                      |
| … amount ≠ order total             | payment captured, order untouched, full refund queued                                                       | `amount_mismatch`           |
| … order `CANCELLED` by the sweep   | re-hold the lines; if all fit, `PAID` (late); else full refund queued (below)                               | `late_paid` / `late_refund` |
| … order already paid               | refund queued (a second payment for one order)                                                              | `duplicate_refund`          |
| `payment_intent.payment_failed`    | nothing: the intent stays open and the stock stays held, so the shopper can try another card                | `failed_attempt`            |
| `payment_intent.canceled`          | payment `VOIDED`; a `PENDING` order → `CANCELLED`, its reservations released (`payment_canceled`)           | `cancelled`                 |
| `refund.updated` / `refund.failed` | our refund row (found by the `refund_id` we put in its metadata) → `SUCCEEDED`/`FAILED`; payment `REFUNDED` | `refund_updated`            |
| intent we didn't create            | nothing (dashboard charge, another app on the account); logged                                              | `unknown_payment`           |

**A failed attempt does not release stock.** The brief said "on failure:
release reservations"; that would be a bad trade. A card decline leaves the
PaymentIntent usable, and releasing the held set on the first decline would
let someone else take it while the shopper types a second card number. The
stock is released when the payment is really over: the intent is cancelled,
or the 60-minute window ends and the sweep cancels the order.

## Commit: reserved and on_hand together

`commitForOrder` (reservations file) locks the order's `ACTIVE` reservations,
then their levels in one id-ordered statement — the same lock order as every
other reservation path, so it can't deadlock with checkouts or the sweep —
gives the units back from `reserved` and marks the rows `COMMITTED` with
`committed_at`. `recordSale` (ledger file) then lowers `on_hand` by the same
units at each level with one `SALE` row carrying the order id, using the
level lock already held. One transaction, with the order becoming `PAID`.
Available stock (`on_hand − reserved`) doesn't move — the units stopped
being available when they were held.

If a supplier sync lowered `on_hand` below what was held, the sale takes what
is left, stops at 0 (as a sync rollback does) and logs the shortfall so the
order can be confirmed with the supplier. The ledger row records the change
that really happened, so `on_hand` = Σ deltas still holds.

## Late payment (decision)

The M5 sweep cancels an order unpaid 60 minutes after placement and releases
its stock. A shopper can still complete payment after that (3-D Secure taking
long, a webhook delayed). M6 does **re-reserve, else refund** (confirmed by
the owner, 2026-12-05):

- in the webhook's transaction, the order's lines are held again from what is
  available **now** (same allocation rules as checkout). If every line fits,
  the order is committed and becomes `PAID` (`order.paid` with `late: true`);
- if anything is short (sold to someone else meanwhile, or the variant is
  gone), nothing is held, the order stays `CANCELLED`, and a full refund is
  queued (`late_payment_out_of_stock`).

The customer is never charged for something we can't ship, and never loses a
sale we could still fulfil. The order keeps the prices it was placed at (that
is what was paid). To shrink the window this happens in, the reconcile job
cancels the open PaymentIntent of an order the sweep cancelled, so a shopper
who returns later can't pay at all; an intent that can no longer be cancelled
(succeeded, or mid-confirmation) is left to its webhook.

## Refunds and the reconcile job

A webhook transaction never calls Stripe. When an event needs a refund, it
writes a `PENDING` `refunds` row and queues `payments.reconcile`, which also
runs every minute. The job (no payload; the database says what is due):

1. **sends pending refunds** with idempotency key `refund:<refund id>` and our
   refund id in Stripe's metadata, then records the answer (a final status is
   never overwritten; `refund.updated` webhooks settle pending ones, matched
   by that metadata even if they arrive before the job saved Stripe's id);
2. **cancels the open payment of a cancelled order** (`cancel-payment:<id>`);
3. **records paid orders with Stripe Tax** (`tax-transaction:<order id>`) and
   saves the transaction id in `orders.tax_transaction_reference`.

Failures are logged and retried on the next pass. System refunds are always
for the whole captured amount, so a succeeded one marks the payment
`REFUNDED`.

## Tax: Stripe Tax

`TAX_PROVIDER=stripe` swaps M5's zero-tax calculator for `StripeTaxCalculator`:

- **Quote** — checkout's quote (outside any transaction, as M5 requires) creates
  a Tax Calculation: line amounts tax-exclusive in minor units, shipping as its
  own amount (its taxability differs by state), the shipping address. The
  calculation id is stored as `orders.tax_reference`, `tax_provider = 'stripe'`,
  and travels in the PaymentIntent's metadata.
- **Cache** — calculations are cached in Redis for 10 minutes by a hash of the
  request, because the checkout view quotes on every load. A cache outage only
  costs an API call.
- **Commit** — after payment the reconcile job creates a Tax Transaction from
  the calculation, which is what Stripe's filing reports count. An abandoned
  checkout's calculation is never reported.
- Products carry no tax code yet: Stripe applies the account's default product
  tax code (set it to tangible goods in the dashboard).
- `TAX_PROVIDER=none` stays for development and tests, and the API still
  refuses to start with it when `NODE_ENV=production`.

## Secrets

`STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` come from the environment only
(documented in `.env.example`). Production refuses to start without them;
outside production the API boots with an "unconfigured" gateway whose every
call fails and which rejects every webhook, so nothing can be marked paid.
Gateway errors are reduced to type/code/request id before logging; keys,
client secrets, signatures and raw bodies are never logged or returned.

## Domain events

| Event                     | When                                                                                             |
| ------------------------- | ------------------------------------------------------------------------------------------------ |
| `payment.created`         | a payment row was created for an order                                                           |
| `payment.succeeded`       | money arrived and the order was paid (`late` when it had been cancelled)                         |
| `payment.failed`          | a card attempt failed; the payment stays open                                                    |
| `payment.voided`          | the intent was cancelled (webhook or reconcile)                                                  |
| `payment.amount_mismatch` | money arrived that doesn't match the order; refunded                                             |
| `order.paid`              | order `PAID` — M7's confirmation email and supplier notice bind here                             |
| `order.cancelled`         | now also `reason: payment_canceled`                                                              |
| `inventory.changed`       | one per level, `reason: sale`, with `orderId`                                                    |
| `inventory.reserved`      | a late payment re-held a cancelled order's lines                                                 |
| `inventory.released`      | now also `reason: payment_canceled`                                                              |
| `refund.requested`        | the system queued a refund (`late_payment_out_of_stock`, `duplicate_payment`, `amount_mismatch`) |
| `refund.succeeded/failed` | Stripe settled one of our refunds                                                                |
| `tax.recorded`            | a paid order's Stripe Tax transaction was created                                                |

Webhook and job writes are system actions (ledger actor
`system:payment-webhook`); the admin routes are read-only, so nothing new is
written to `audit_logs`.

## Properties, and the test that holds each one

All in `apps/api/src/payments/payments.test.ts` unless noted. The gateway is
faked **at the interface** (create, cancel, refund — no network); webhook
parsing is the real `StripeGateway` with the SDK's real signature check.

| Property                                                                                                                          | Test                                                   |
| --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| The intent is for the stored order total (tax included); retries give the same intent and one row                                 | `charges the order total … once, however often asked`  |
| **Tampered amounts**: a client-sent amount, currency, order id or total → 400, nothing created                                    | `refuses any client-sent amount …`                     |
| Only the checkout owner can pay (404 otherwise); no order → 409; provider down → 502 without secrets                              | `only the checkout owner can pay …`                    |
| No payment after the window or for a paid order                                                                                   | `refuses to open a payment after the window …`         |
| **Commit**: order PAID, reservations COMMITTED, reserved −4 and on_hand −4, one SALE row, Σ ledger = on_hand, available unchanged | `order → PAID; reservations COMMITTED …`               |
| A split hold commits at each warehouse                                                                                            | `a split hold commits at both warehouses …`            |
| **Replay** of a processed event → 200 `replayed`, no events, no ledger rows, one webhook row                                      | `a replayed event is a no-op`                          |
| **Concurrency**: one event ×6 at once + a second event id for the same payment → exactly one commit                               | `exactly once under concurrent duplicates …`           |
| **Wrong amount** never pays; full refund sent by reconcile with an idempotency key, never twice                                   | `a wrong amount never pays the order …`                |
| Intents we didn't create, or that claim another order, change nothing                                                             | `an intent this system did not create …`               |
| Paid order's tax calculation is committed once                                                                                    | `commits the tax calculation … once`                   |
| **Bad signature**: missing, garbage, foreign secret, stale timestamp, body edited after signing → 400, nothing recorded           | `rejects bad, missing, foreign and stale signatures …` |
| Unknown gateway → 404; verified but malformed → 400                                                                               | `404 for a gateway that does not exist …`              |
| A declined card keeps the order and its stock; a later success pays                                                               | `a declined attempt keeps the order …`                 |
| A cancelled intent cancels the order and releases its stock                                                                       | `a cancelled intent cancels the order …`               |
| Reconcile voids a cancelled order's open intent; leaves one that can't be cancelled                                               | `the reconcile job cancels the open payment …`         |
| **Late payment**, stock there → re-held and PAID; stock gone → refunded, no stock moves                                           | `late payment …` (two tests)                           |
| A refund's webhook is matched by our id even before reconcile saved Stripe's; final status sticks                                 | `a refund's later status arrives by webhook …`         |
| DB: SALE needs an order id; COMMITTED needs `committed_at`; PAID needs `paid_at`                                                  | `database invariants`                                  |
| **Authz**: no session / customer → 401; FULFILLMENT → 403; STAFF reads; strict query                                              | `needs payment:read …`                                 |
| **No N+1**: payment list (1 vs 5 rows) and detail run constant query counts                                                       | `list and detail run a fixed number of queries`        |
| Signature verification, event mapping, decline codes, refund metadata, wrong shapes                                               | `apps/api/src/payments/stripe-gateway.test.ts`         |
| Stripe Tax request mapping, cache hit/miss, corrupt cache ignored, idempotent transaction                                         | `apps/api/src/checkout/stripe-tax.test.ts`             |
| `reserved` and `on_hand` each still have one writer                                                                               | `apps/api/src/inventory/inventory.test.ts`             |
| `payment:read` for STAFF, not FULFILLMENT                                                                                         | `packages/shared/src/auth/permissions.test.ts`         |

## Manual verification (Stripe test mode)

```bash
docker compose up -d
pnpm --filter @pgautohub/db exec prisma migrate deploy
pnpm --filter @pgautohub/api build
# .env: STRIPE_SECRET_KEY=sk_test_…, TAX_PROVIDER=stripe (or none),
#       STRIPE_WEBHOOK_SECRET from the next command
stripe listen --forward-to localhost:4000/api/v1/webhooks/stripe
node apps/api/dist/main.js
node apps/api/dist/worker.js
```

Place an order as in [cart-checkout.md](cart-checkout.md#manual-verification),
then:

```bash
curl -c jar -b jar -X POST -H 'content-type: application/json' -d '{}' \
  http://localhost:4000/api/v1/checkouts/<checkout>/payment          # → clientSecret, pi_… id
stripe payment_intents confirm <pi_…> --payment-method pm_card_visa  # Stripe sends payment_intent.succeeded
```

The order is now `PAID`, its reservations `COMMITTED`, and the ledger shows a
`SALE` row per level. Resending the event from the Stripe dashboard returns
`outcome: replayed`.

## Decisions worth knowing

- **Only the webhook moves money state.** The browser's "payment succeeded"
  is a UI hint; the order turns `PAID` only on a signed event.
- **Payments are created per order, not per checkout view**, after the order
  exists — the amount is then an immutable stored total, not a quote.
- **One intent per order** (idempotency key from the order id). A second
  payment for one order can only arrive from outside, and is refunded.
- **Late payment: re-reserve, else refund** (above).
- **Declines don't release stock**; cancellation and the window do.
- **Gateway calls never run in a transaction or a webhook request**: refunds,
  voids and tax records go through the reconcile job with idempotency keys.

## Known gaps, deliberately deferred

- ~~Staff refunds, partial refunds, refund-and-restock, Stripe Tax
  reversals~~ — done in M7 ([orders.md](orders.md#refunds)). Line-level
  returns (restock part of a shipped order) are still not built.
- ~~Refunds made in the Stripe dashboard~~ — M7 records them as `DASHBOARD`
  refunds from `refund.created/updated`.
- ~~Disputes~~ — M7 mirrors `charge.dispute.*` into `payment_disputes` and
  emails an alert; responding still happens in the Stripe dashboard.
- ~~Confirmation email and supplier notification~~ — M7, on `order.paid`.
- ~~Discount codes~~ — M7.
- **Webhook events to add in the Stripe dashboard for M7:** `refund.created`,
  `charge.dispute.created`, `charge.dispute.updated`, `charge.dispute.closed`,
  `charge.dispute.funds_withdrawn`, `charge.dispute.funds_reinstated`.
- **Products have no tax code**; Stripe uses the account default. Add a
  per-product tax code if non-taxable items (e.g. some services) ever appear.
- **The storefront payment page** (Stripe.js Payment Element) is M8.
