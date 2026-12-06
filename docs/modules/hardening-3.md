# Hardening pass 3 (after M7–M8)

Status: complete. This is the third cross-cutting hardening pass that ADR 0002
schedules every 2–3 modules. It was done before M9, so the GMC feed starts on
order, storefront and checkout code that has been audited.

Scope:

- M7: orders, fulfilment, refunds, cancellation, discount codes, the email outbox, and customer password reset and email verification.
- M8: the storefront read API, the `orderStatusPath`/`statusPath` checkout additions, the shared storefront schemas and JSON-LD, the browser entry, and the Next.js storefront (proxy allowlist, legacy redirects, checkout and payment flow, fragment-token pages).
- Where an M7 rule depends on older code, that code too: refund settlement in `payments.service.ts`, and the API's `trust proxy`.
- A fix for each finding, each with a test.
- One migration (CHECK constraints only, no new table). No new dependency.

## Findings and fixes

Severity: **high** = exploitable, loses data, or breaks a legal duty; **medium** = a rule in CLAUDE.md broken, or a failure that corrupts state or takes a route down; **low** = missing defence-in-depth.

| #   | Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Sev    | Fix                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Cancelling a paid order cancelled its shipments, restocked the units and refunded the customer, but never told the dropship supplier. `order.paid` had already queued the supplier's work order. The supplier would ship goods we had refunded, and the RESTOCK rows would count units that had left the warehouse.                                                                                                                                                                   | medium | `cancel` handles each cancelled shipment's work order in the same transaction. A work order still unsent (`PENDING`, `attempts = 0`) is withdrawn: FAILED with "Withdrawn: …", so it is never sent. One already sent, or being sent, gets a `supplier_order_cancelled` email to the same address (dedupe `supplier_order_cancelled:<shipment>`). The withdrawal is a conditional update on the row the sender claims, so a send in flight is never withdrawn silently. |
| 2   | Lock order inversion. Staff refunds and cancellation lock order → payment. Settling a refund (reconcile job, `charge.refund.updated` webhook) locked the refund, updated the payment, and only then locked the order. A settlement and a staff refund on the same order could deadlock. Postgres aborts one: a 500 for staff, or a failed reconcile or webhook that is retried later. The documented rule ("every M7 write locks the order first") was broken.                        | medium | `settleRefund` reads the refund's order id (immutable, no lock needed) and locks the order before touching the refund or the payment. Lock order is now order → refund → payment everywhere.                                                                                                                                                                                                                                                                           |
| 3   | `trust proxy` was `1`: Express trusted whatever peer connected. Anyone reaching the API port directly could send `X-Forwarded-For: <anything>` and get a fresh rate-limit bucket per request (order-status probing, password-reset confirm, register, place order). storefront.md also said Next's proxy adds `X-Forwarded-For`. It does not: Next 15's rewrite proxy forwards the browser's header untouched. The pre-launch plan to "count two hops" was built on that wrong claim. | medium | `trustProxySetting`: by default only private-network peers are trusted (`loopback, linklocal, uniquelocal`). Express walks the header from the right past trusted addresses, so Caddy → API and Caddy → Next → API both resolve to the address Caddy wrote, with no hop count to keep in step. `TRUST_PROXY` overrides it. `true` and `*` are refused at startup. Documented in `.env.example` and storefront.md.                                                      |
| 4   | Money arithmetic outside the money utils. The discount `MIN_SUBTOTAL` message built its amount with `(minor / 100).toFixed(2)`.                                                                                                                                                                                                                                                                                                                                                       | low    | Uses `format(money(...))`: "Spend at least $123.45 to use this code".                                                                                                                                                                                                                                                                                                                                                                                                  |
| 5   | No CHECK held an order's money together. A later write (a script, a bug, a hand edit) could leave `total_minor` different from subtotal − discount + shipping + tax, a discount larger than the subtotal, or a line total different from quantity × unit price. Refunds, Stripe Tax and reports all read these columns.                                                                                                                                                               | low    | Migration `order_totals_checks`: `orders_totals_add_up` and `order_lines_total_is_quantity_times_price`, computed in `bigint` so the product can't overflow inside the check. Every existing test-database row was checked first: none violated them.                                                                                                                                                                                                                  |

## Shape of the changes

| Concern                      | Where                                                                                                                                                                      |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Supplier told on cancel      | `apps/api/src/orders/refunds.service.ts` (`withdrawWorkOrders`), `email-templates.ts` (`supplierOrderCancelledEmail`), `email-outbox.ts` (kind `supplier_order_cancelled`) |
| Refund settlement lock order | `apps/api/src/payments/payments.service.ts` (`settleRefund`)                                                                                                               |
| Trusted proxies              | `apps/api/src/common/configure-app.ts` (`trustProxySetting`), `.env.example` (`TRUST_PROXY`)                                                                               |
| Discount message             | `packages/shared/src/checkout/discounts.ts` (`discountProblem`)                                                                                                            |
| Order money CHECKs           | `packages/db/prisma/migrations/20261206180000_order_totals_checks`                                                                                                         |

No API contract change. The admin order detail's `emails` can now include a `supplier_order_cancelled` row, and a withdrawn work order shows as FAILED with its reason.

## Properties, and the test that holds each one

| Property                                                                                                                                                               | Test                                                                          |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| A work order not yet sent is withdrawn on cancel and never delivered; one already sent is followed by exactly one cancellation (replay-safe), with no prices           | `orders.test.ts` › tells the supplier: an unsent work order is withdrawn…     |
| While a staff action holds an order's lock, settling one of its refunds waits on the order and holds nothing else, so the staff action can still take the payment lock | `orders.test.ts` › settling a refund takes the order lock before the payment… |
| A public peer's `X-Forwarded-For` is ignored; private-network proxies are trusted; `TRUST_PROXY` names them; "trust everyone" is refused                               | `configure-app.test.ts` › trust proxy (2 tests)                               |
| The minimum-spend message is formatted by the money utils                                                                                                              | `discounts.test.ts` › states the minimum spend through the money utils…       |
| The database refuses an order whose total doesn't add up, or a line whose total isn't quantity × price; a consistent change still works                                | `orders.test.ts` › database invariants (M7) › rejects rows that break…        |

The lock-order test is deterministic. It holds the order lock in one
transaction, starts the reconcile job, and waits until Postgres reports the
job blocked by that transaction (`pg_blocking_pids`). Then it asks for the
payment lock with `NOWAIT`. Before the fix the job already held the payment,
so `NOWAIT` failed; this is where the two would have deadlocked.

## Checked and found sound

- **Authz:** every admin order, refund, cancel and discount route has its permission at the guard and again in the service. Customers reach only their own orders (404 otherwise). The order-status link is an HMAC compared in constant time and rate-limited.
- **Tampered input and replays:** refund and cancel bodies are strict; the amount is checked under the payment lock; Idempotency-Keys are scoped to the order; duplicate shipment lines are refused by the schema; reset and verify tokens are consumed by a conditional update.
- **Discount races:** codes are locked after the levels in placeOrder, and nothing locks them in the other order.
- **Information leaks:** storefront responses carry no cost, supplier, warehouse or stock count (`availableQuantity` is never mapped). Work orders carry no prices. Admin email rows show no bodies. Sensitive bodies are erased once sent.
- **N+1:** storefront list, detail, nav and sitemap, and admin and customer order reads, have query-count tests; nothing new was found.
- **One truth:** storefront status and price come only from `AvailabilityService.forVariants`. The listing SQL reads `variant_availability` only to filter and sort.
- **XSS:** JSON-LD escapes `<`, `>`, `&`, U+2028 and U+2029. Email templates escape every interpolation. `dangerouslySetInnerHTML` is used only for JSON-LD.
- **Open redirects:** every legacy redirect and client navigation goes to a fixed internal path. The Stripe `return_url` is the page origin plus the API's status path.
- **Proxy allowlist:** only shopper prefixes are rewritten. `carts/current` does not expose the admin `/carts` list; `checkouts` contains only shopper routes.

## Decisions worth knowing

- **Withdraw rather than retract when possible.** If the work order never left, the supplier is told nothing. Sending an order and then a cancellation risks the two arriving out of order: outbox ids are random, so delivery order isn't guaranteed.
- **The edge owns the client address.** No setting in the API can make a header it receives from Next trustworthy if the shopper could write it. Caddy overwriting `X-Forwarded-For`, and private Next/API ports, are deployment requirements for the pre-launch pass. The API now refuses to be configured to trust everyone.
- **In development, all storefront traffic shares one rate-limit bucket**, because every request reaches the API from the Next process. The limits are set high for this reason (hardening-2.md).

## Known gaps, still deferred

- The order-status token sits in the URL path, so access logs (Caddy, Next, API) record it and it never expires. Rotating `ORDER_LINK_SECRET` revokes every link at once. Moving it to a fragment would change every emailed link. Pre-launch: keep paths out of retained access logs, or redact them.
- A cancellation email to a supplier is a request, not a guarantee. If a unit had already shipped untracked, staff learn it from the supplier's reply. Line-level returns and RMA stay deferred (orders.md).
- Two flaky tests in older suites (not changed here) failed once in the full run and passed when re-run: `packages/db` `seed.test.ts` counts products in `pgautohub_test` while the API suite adds fixtures to it in parallel, and `products.test.ts` › admin list N+1 sometimes counts a stray query left over from its own seeding (7 vs 5, fewer for more rows). Fix: give the db suite its own database or run it before the API suite; settle in-flight work before counting.
- Everything listed as deferred in orders.md, storefront.md, payments.md and hardening-2.md is unchanged.
