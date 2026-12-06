# M7: Orders, fulfilment, refunds, discounts, email

Session 10. Built on M5 (orders, holds) and M6 (payments, the reconcile job).

What M7 adds:

- When an order is paid, it gets one shipment per warehouse. The customer gets a confirmation email and each dropship supplier gets a work order.
- Staff ship each shipment with a carrier and tracking number. The order moves PAID → PARTIALLY_FULFILLED → FULFILLED.
- Admin and customer order views.
- Staff refunds, full and partial, with Stripe Tax reversals.
- Refunds made in the Stripe dashboard and disputes are recorded from webhooks.
- A paid order that hasn't shipped can be cancelled, which puts its stock back.
- Basic discount codes.
- A transactional email outbox, delivered through Resend.
- Customer password reset and email verification.

Migration `20261206090000_orders_fulfillment` adds 5 tables, bringing the total to 47. Like every migration, it has only been applied to `pgautohub_test`. No new dependency: Resend is called with `fetch`.

## Shape

```
apps/api/src/orders/
  order-paid.ts          onOrderPaid(tx): shipments + outbox rows, in the payment's transaction
  order-status.ts        recomputeFulfillment(tx): PAID → PARTIALLY_FULFILLED → FULFILLED
  order-locks.ts         lockOrder / lockPayingPayment (FOR UPDATE, order before payment)
  orders.service.ts      admin list/detail, customer history, status-link page
  fulfillment.service.ts manual shipments, ship, deliver (order:fulfill)
  refunds.service.ts     staff refunds and cancellation (order:refund)
  orders.controller.ts   /orders, /account/orders, /order-status
apps/api/src/discounts/  discount codes CRUD (discount:read / discount:write) + lookup/lock
apps/api/src/email/
  mailer.ts              Mailer seam; ResendMailer (fetch), LogMailer (dev)
  email-outbox.ts        queueEmail(tx): INSERT … ON CONFLICT (dedupe_key) DO NOTHING
  email.service.ts       sendDue() (the email.send job) + operator alerts
  email-templates.ts     text + escaped HTML for every email
  email-config.ts        STOREFRONT_URL, STORE_ALERT_EMAIL, order-status link HMAC
packages/shared/src/checkout/discounts.ts   pure discount rules (problem, amount)
packages/shared/src/schemas/orders.ts       zod for every new route
```

## Endpoints

| Route                                                       | Permission                         | Notes                                                                                                                                                   |
| ----------------------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /orders`                                               | `order:read`                       | Filters: `status`, `customerId`, `q` (`#123` or an email fragment). `refundedMinor` is included only with `payment:read`.                               |
| `GET /orders/:id`                                           | `order:read`                       | Lines with `shippedQuantity` and `unassignedQuantity`, plus shipments and emails. Payments, refunds and disputes are included only with `payment:read`. |
| `POST /orders/:id/shipments`                                | `order:fulfill`                    | A manual shipment for unassigned units. Over-assigning → 422 `QUANTITY_EXCEEDS_UNASSIGNED`. An order that isn't paid → 409.                             |
| `POST /orders/:id/shipments/:sid/ship`                      | `order:fulfill`                    | `{ carrier, trackingNumber }`. Moves PENDING → SHIPPED, else 409 `SHIPMENT_NOT_PENDING`. Recomputes the order status and queues the customer's email.   |
| `POST /orders/:id/shipments/:sid/deliver`                   | `order:fulfill`                    | Moves SHIPPED → DELIVERED.                                                                                                                              |
| `POST /orders/:id/refunds`                                  | `order:refund`                     | `Idempotency-Key` + `{ amountMinor, reason, note? }`. Returns 201 `{ refund, replayed }`.                                                               |
| `POST /orders/:id/cancel`                                   | `order:refund`                     | `Idempotency-Key` + `{ reason, note? }`. Only for PAID orders with nothing shipped.                                                                     |
| `GET/POST /discount-codes`, `GET/PATCH /discount-codes/:id` | `discount:read` / `discount:write` |                                                                                                                                                         |
| `GET /account/orders`, `GET /account/orders/:id`            | customer session                   | The customer's own orders only; anyone else's → 404.                                                                                                    |
| `GET /order-status/:id/:token`                              | none (HMAC token)                  | Rate-limited to 60 per 10 minutes per IP.                                                                                                               |
| `POST /auth/customer/password-reset/request`                | none                               | Always 202. Limited to 5 an hour per IP and per email.                                                                                                  |
| `POST /auth/customer/password-reset/confirm`                | none                               | 204, or 400 `TOKEN_INVALID`.                                                                                                                            |
| `POST /auth/customer/verify-email`                          | none                               | 204, or 400 `TOKEN_INVALID`.                                                                                                                            |
| `POST /auth/customer/verify-email/resend`                   | customer session                   | Limited to 3 an hour.                                                                                                                                   |

Who holds which permission:

- `order:fulfill`: OWNER, ADMIN, FULFILLMENT.
- `order:refund` and `discount:write`: OWNER and ADMIN.
- STAFF can read orders, payments and discount codes.

## When an order is paid

`PaymentsService.commitPaidOrder` calls `onOrderPaid` in the same transaction that marks the order PAID and commits its stock. So all of the following happens exactly once, together with the payment. A replayed or duplicate webhook is a no-op, because of `payment_webhook_events`.

1. **Shipments.** One PENDING shipment per warehouse that the committed stock came from (`CommitResult.levels`). Each holds the units of each order line taken there. A supplier's warehouse gives a dropship shipment (`supplier_id` set); our own warehouse gives one with no supplier. Lines with no committed stock (untracked variants) stay unassigned; staff put them in a manual shipment. A late payment that re-runs this path never creates a second set.
2. **Customer confirmation.** Queued with dedupe key `order_confirmation:<orderId>`. It includes the order-status link.
3. **Supplier work orders.** One per supplier shipment, sent to `suppliers.contact_email`, with dedupe key `supplier_order:<shipmentId>`. It lists what to send and where (our SKU, the supplier's SKU, quantity, address), with **no prices**. A supplier with no contact address gets the shipment but no email; staff forward the order by hand.

## Order status

Status is derived from the shipments by `recomputeFulfillment`. Cancelled shipments are ignored:

| Shipped units | Status                          |
| ------------- | ------------------------------- |
| none          | PAID                            |
| some          | PARTIALLY_FULFILLED             |
| all           | FULFILLED (sets `fulfilled_at`) |

`REFUNDED` means the paying payment is fully refunded, and is set only from PAID, PARTIALLY_FULFILLED or FULFILLED. A partially refunded order keeps its fulfilment status, while its payment becomes PARTIALLY_REFUNDED. A cancelled order stays CANCELLED when its refund settles.

## Refunds

- **The amount is never trusted.** It is checked against what is refundable on the payment that paid the order (captured minus every PENDING or SUCCEEDED refund). The check runs under that payment's row lock, so two staff refunding at once can never return more than was paid. The body is strict: a currency, payment id or "refundable" field is a 400.
- **No gateway call in the request.** The refund row is written PENDING with its audit entry (`order.refund_requested`) in one transaction. The `payments.reconcile` job sends it with the idempotency key `refund:<id>` (the M6 pattern). The response is 201 while the money moves later.
- **Idempotency.** The `Idempotency-Key` is scoped to the order and stored as `refunds.idempotency_key` (unique).
  - The same key with the same body returns the first refund (`replayed: true`).
  - The same key with a different body → 409 `IDEMPOTENCY_KEY_REUSED`.
  - A concurrent duplicate that loses the unique race is answered as a replay.
- **Settling** (webhook or reconcile):
  - The payment becomes PARTIALLY_REFUNDED or REFUNDED, based on the sum of SUCCEEDED refunds. A system refund (amount mismatch, late payment) always returns everything that was captured, so it counts as full.
  - The customer gets a `refund_issued` email.
- **Stripe Tax reversal.** This is reconcile step 4. It covers every SUCCEEDED refund with `reverses_tax` and no `tax_reversal_reference`, once the order's tax transaction is recorded.
  - Mode is `full` when one refund covers the whole order total and nothing was reversed before it. Otherwise it is `partial`, by the refunded amount (tax included, `flat_amount`).
  - Reference `order-N-refund-<id>`, idempotency key `tax-reversal:<id>`.
  - CHECK `refunds_reversal_only_when_due`.
- **Dashboard refunds.** A `refund.created/updated` event that doesn't match one of our refunds (by our metadata id or Stripe's id) is recorded as a `DASHBOARD` refund for the payment. It then settles like any other, tax reversal included. Later events for it match by Stripe's id.
- **Kinds.**
  - `SYSTEM` (M6: amount mismatch, late payment).
  - `STAFF`: CHECK `refunds_staff_attributed` requires `requested_by_id` and `idempotency_key`.
  - `DASHBOARD`.

### Cancelling a paid order

`POST /orders/:id/cancel` runs in one transaction. Only PAID orders qualify; any shipped unit → 409 `ORDER_ALREADY_SHIPPED` (refund instead).

1. Locks the order, then the paying payment.
2. Cancels the PENDING shipments.
3. Writes `RESTOCK` ledger rows for their units. These are capped at what the order's `SALE` rows took at that warehouse, minus anything already restocked.
   - Tells the supplier (hardening pass 3): a work order still unsent in the outbox (`attempts = 0`) is withdrawn (FAILED, "Withdrawn: …"); one already sent or being sent is followed by a `supplier_order_cancelled` email to the same address.
4. Sets the order CANCELLED with `cancelled_at`.
5. Refunds everything still refundable as a STAFF refund.
6. Audits `order.cancelled`.

A repeat after it succeeded is answered as a replay.

## Disputes

`charge.dispute.*` events are mirrored into `payment_disputes`, one row per Stripe dispute, keeping its status, amount, reason and `closed_at`.

- **When a dispute opens:** `dispute.opened` is emitted and an alert email goes to `STORE_ALERT_EMAIL`.
- **Closed statuses:** won, lost, warning_closed, prevented.
- **Lost disputes:** a lost dispute is **not** turned into a refund row. The dispute row records that Stripe took the money.
- **Responding:** happens in the Stripe dashboard.

## Discount codes

- **Code format.** Codes are stored upper case (CHECK `^[A-Z0-9_-]{3,40}$`) and matched by upper-casing the input.
- **Kinds.** `PERCENTAGE` (basis points, at most 10000) or `FIXED` (minor units). Optional settings: `min_subtotal_minor`, `usage_limit`, `starts_at`/`ends_at`, `is_active`. The code and its kind can't change after creation.
- **What it applies to.** Merchandise only: shipping and the free-shipping threshold use the subtotal before discount. The discount is spread over the lines in proportion (`allocate`, exact to the cent), so Stripe Tax is calculated on discounted line amounts.
- **Checkout.**
  - `PATCH /checkouts/:id { discountCode }` validates the code against the cart. A failure → 422 `DISCOUNT_INVALID` with a `reason`: INACTIVE, NOT_STARTED, EXPIRED, USAGE_LIMIT, CURRENCY or MIN_SUBTOTAL.
  - Every quote re-checks it. The view shows `discountError` if it lapsed.
- **Placing the order.**
  - The code row is locked (`FOR UPDATE`) and re-checked, including usage, which counts redemptions on orders that are not cancelled.
  - The order stores `discount_minor` and a snapshot of the code text, and a `discount_redemptions` row is written.
  - A code used up meanwhile → 409 `DISCOUNT_INVALID`. A changed amount → 409 `TOTAL_CHANGED`.
- **Minimum charge.** A total under 50 cents → 422 `TOTAL_BELOW_MINIMUM` (Stripe can't charge less). The view shows `belowMinimum`.

## Email

**The outbox.** Writes never send mail. They insert into `email_outbox` inside their own transaction. Each row has a unique `dedupe_key`, so a replayed cause queues nothing new.

**Delivery.** The `email.send` job delivers the outbox. It runs every minute, and is also queued after writes that queue mail.

1. It claims due rows with `FOR UPDATE SKIP LOCKED` and pushes their next attempt forward.
2. It sends outside any transaction, with the dedupe key as Resend's `Idempotency-Key`. A worker that crashes after Resend accepted a message can't deliver it twice.
3. On success the row is marked SENT.

**Failures.**

- A 429, a 5xx or a network failure backs off 1, 2, 4 … minutes, up to an hour.
- Any other 4xx is permanent: FAILED.
- After 8 attempts the row is FAILED.
- The admin order detail lists every email of an order with its status and last error.

**Sensitive emails.** Password reset and email verification carry a bearer token. Their bodies are erased once sent.

**Operator alerts** go to `STORE_ALERT_EMAIL` for a halted supplier sync and an opened dispute. They follow the committed event instead of sharing its transaction, so a crash in between can lose one alert. Both are still visible in the admin.

**Order-status links.** The link is `STOREFRONT_URL/orders/status/<id>/<HMAC-SHA256(order id, ORDER_LINK_SECRET)>`. Nothing is stored. Rotating the secret revokes every link. Production refuses to run without a 32+ character secret.

**Kinds.** order_confirmation, supplier_order, shipment_shipped, refund_issued, password_reset, email_verification, alert.

## Customer password reset and email verification

**Tokens.**

- 32 random bytes, base64url. Only the SHA-256 is stored, in `customer_tokens` (with purpose and expiry).
- Each token is single-use: it is consumed by a conditional update, so two concurrent uses can't both succeed.
- A token for one purpose never works for the other.
- A new token voids the older unused ones of the same purpose.

**Reset.**

- A request always answers 202, whether or not the account exists.
- The link (valid 60 minutes) points to `/account/reset-password#token=…`. The token sits in the fragment, so it never reaches server logs or Referer headers.
- Confirming sets the password, audits it, and ends every session the customer has.

**Verification.**

- Sent at registration. Valid 48 hours.
- Sets `customers.email_verified_at`.
- Nothing requires a verified email yet.

## Domain events (new)

| Event                                                                                                | Emitted when                                       |
| ---------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `order.status_changed`                                                                               | Fulfilment, refund or cancellation moves an order. |
| `shipment.created` / `shipped` / `delivered` / `cancelled`                                           | A shipment changes.                                |
| `dispute.opened` / `updated` / `closed`                                                              | A dispute webhook arrives.                         |
| `discount_code.created` / `updated`, `discount.redeemed`                                             |                                                    |
| `email.queued` / `sent` / `failed`                                                                   |                                                    |
| `tax.reversed`                                                                                       | A Stripe Tax reversal is recorded.                 |
| `customer.password_reset_requested` / `password_reset` / `verification_requested` / `email_verified` |                                                    |

Changed events:

- `inventory.changed` reason adds `restock`.
- `order.cancelled` reason adds `staff`.
- `refund.requested` carries `kind`.

## Properties, and the test that holds each one

All tests are in `apps/api/src/orders/orders.test.ts`, unless noted.

| Property                                                                                                                                 | Test                                                    |
| ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Payment creates per-warehouse shipments, a confirmation and a price-free supplier work order, exactly once under replay                  | `creates one shipment per warehouse …`                  |
| A supplier without an address gets a shipment and no email                                                                               | `a supplier with no contact address …`                  |
| PAID → PARTIALLY_FULFILLED → FULFILLED; tracking validated; STAFF refused; double-ship 409; deliver only after ship                      | `PAID → PARTIALLY_FULFILLED → FULFILLED …`              |
| Manual shipments can't over-assign; unpaid orders take none                                                                              | `untracked lines are left unassigned …`                 |
| FULFILLMENT sees no money fields; customers aren't admins                                                                                | `order:read for list and detail …`                      |
| Admin list and detail: constant query counts                                                                                             | `list and detail run a fixed number of queries`         |
| Customer history: own orders only, constant queries, others 404                                                                          | `history shows only the customer’s own orders …`        |
| Status link: right token only                                                                                                            | `the status-page link works with its token only`        |
| Partial then full refunds through reconcile, partial tax reversals, nothing sent twice                                                   | `partial, then the rest …`                              |
| A single whole-order refund reverses tax in full                                                                                         | `one refund of the whole order …`                       |
| Tampered amounts and extra fields refused, nothing written                                                                               | `refuses tampered amounts and bodies …`                 |
| Idempotency replay, key reuse 409, concurrent refunds never exceed payment                                                               | `Idempotency-Key: …`                                    |
| STAFF and FULFILLMENT can't refund or cancel; unpaid → 409                                                                               | `needs order:refund …`                                  |
| Cancel: shipments cancelled, restock where `on_hand` = Σ ledger, full refund, replay-safe                                                | `cancels pending shipments …`                           |
| Cancel refused after shipping                                                                                                            | `refuses once anything has shipped`                     |
| Dashboard refund recorded once, later events match                                                                                       | `records a refund made in the Stripe dashboard …`       |
| Dispute mirrored, alert once, replay no-op, lost ≠ refund                                                                                | `mirrors a dispute …`                                   |
| Discount CRUD, authz, audit                                                                                                              | `CRUD with authz …`                                     |
| Discount off merchandise, order snapshot and redemption                                                                                  | `applies at checkout …`                                 |
| Every invalid-code reason explained                                                                                                      | `explains why a code does not apply`                    |
| Usage limit holds under concurrency                                                                                                      | `a usage limit holds under concurrent orders`           |
| Total under 50 cents refused                                                                                                             | `refuses an order below the $0.50 …`                    |
| Outbox dedupe, idempotency key, sensitive bodies erased                                                                                  | `sends with the row’s dedupe key …`                     |
| Retry backoff, permanent failure, final attempt                                                                                          | `backs off on a retryable failure …`                    |
| Sync-halt alert only with an address                                                                                                     | `turns a halted supplier sync into an operator alert …` |
| Reset: silent, single-use, voided by a newer one, expiry, sessions revoked, hashes only                                                  | `reset: …`                                              |
| Verification single-use; reset token can't verify                                                                                        | `verification: …`                                       |
| DB CHECKs (RESTOCK↔order, discount↔code, CANCELLED/FULFILLED times, STAFF attribution, shipment times, outbox SENT↔sent_at, code format) | `rejects rows that break …`                             |
| Resend: headers, body, retryable vs permanent, key never in errors; templates escape input; work order has no prices; status-link HMAC   | `apps/api/src/email/email.test.ts`                      |
| Partial tax reversal sends `flat_amount`; idempotency key per refund                                                                     | `apps/api/src/checkout/stripe-tax.test.ts`              |

## Decisions worth knowing

- **Shipments are created in the payment's transaction,** not by a listener. They can't be lost or duplicated, and their units are exactly what was committed.
- **One work-order email per supplier shipment,** not per order. Each supplier sees only its own warehouse's units and never a price.
- **Status is derived, never set by hand.**
- **Usage limits count only orders that are not cancelled.** A code freed by a cancelled order can be used again. Edge case: a late payment (M6) that re-reserves a cancelled order can push a code one past its limit. Accepted at this volume.
- **Cancellation is all-or-nothing** before shipping. Once anything has shipped, refund instead; returns go through the supplier.
- **No new dependency.** Resend's API is one authenticated JSON POST. The SDK would add a package for exactly that call (contrast Stripe, whose SDK earns its place with signature verification).

## Known gaps, deliberately deferred

- **Line-level returns and partial restock** of shipped orders (RMA). Refunds are money-only once anything has shipped.
- **Admin password reset by email.** An owner resets an admin's password directly.
- **Responding to disputes** happens in the Stripe dashboard. A lost dispute is not reflected in the order status.
- **Order emails are plain templates** in the API. No branding, no per-supplier formats (CSV or API order placement would be v2).
- **The storefront and admin UIs** for all of this are M8 (storefront) and later admin work. Only the API exists.
- **Carrier tracking links and delivery webhooks** are not built. DELIVERED is set by staff.
- **Email bounce and complaint webhooks** from Resend are not processed.
