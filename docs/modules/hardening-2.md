# Hardening pass 2 (after M4–M6)

Status: complete. The second cross-cutting hardening pass that ADR 0002
schedules every 2–3 modules. It was done before M7, so orders and
fulfillment start on inventory, checkout and payments code that has been
audited.

Scope:

- An audit of what M4–M6 shipped: supplier sync, the ledger, reservations, cart, checkout, Stripe payments and Stripe Tax.
- One known bug left over from M3.
- A fix for each finding, each with a test.
- No new features, no migration and no new dependency.

## Findings and fixes

Severity: **high** = exploitable, loses data, or breaks a legal duty; **medium** = a rule in CLAUDE.md broken, or a failure that corrupts state or takes a route down; **low** = missing defence-in-depth.

| #   | Finding                                                                                                                                                                                                                                                                     | Sev    | Fix                                                                                                                                                                                                                                                             |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `updateProductSchema` was `createProductSchema.partial()`, and zod 4 still applies defaults inside `.partial()`. So `PATCH /products/:id {title}` reset `status` to DRAFT, which unpublished the product, and wiped `categoryIds`. (This was the "known bug" in CLAUDE.md.) | high   | A shared `productFieldsSchema` has no defaults. Create adds the defaults; update is `productFieldsSchema.partial()`.                                                                                                                                            |
| 2   | Supplier-sync apply locked its levels with `… FOR UPDATE` and no `ORDER BY`. Rollback locked levels one by one in ledger order. Reservations and payments lock levels in id order, so a sync running during checkout could deadlock. (This was the M5 known gap.)           | medium | Apply locks with `ORDER BY id`. Rollback first locks every level it will touch in one id-ordered statement.                                                                                                                                                     |
| 3   | The Stripe Tax cache key was a hash of the request alone. Two checkouts with the same cart and address within 10 minutes got the same calculation. A calculation becomes a tax transaction only once, so the second order's tax could never be recorded for filing.         | high   | `TaxRequest.scope` (the checkout id) is part of the cache key: one calculation per checkout.                                                                                                                                                                    |
| 4   | A Stripe Tax error threw out of `CheckoutService.quote`. An outage or an address Stripe can't tax turned checkout GET and PATCH into a 500, so the shopper couldn't even fix the address.                                                                                   | medium | Quote catches the error. The view shows `taxError` with no total. Placing an order returns 422 `TAX_ADDRESS_INVALID` (Stripe `customer_tax_location_invalid`) or 503 `TAX_UNAVAILABLE`. The log line has the error kind and the checkout id, never the address. |
| 5   | Cart routes had no rate limit, and checkout start, GET and PATCH had none either. Each checkout read can cost a Stripe Tax call, and each cart write takes row locks.                                                                                                       | medium | Per-IP limits per 10 minutes: cart reads 600, cart writes 300, checkout reads 600, checkout start and update 120 (one shared budget). Order placement (30) and payment (30) were already limited.                                                               |
| 6   | Sync apply re-read the uploaded file from storage without checking it against the checksum recorded at upload. A file swapped in storage after the preview would be applied unreviewed.                                                                                     | low    | `readVerified` compares sha256 with `run.checksum`. On a mismatch the run is FAILED and nothing is written.                                                                                                                                                     |

## Shape of the changes

| Concern                          | Where                                                                                    |
| -------------------------------- | ---------------------------------------------------------------------------------------- |
| Product create vs update schemas | `packages/shared/src/schemas/catalog.ts` (`productFieldsSchema`)                         |
| Sync lock order, checksum check  | `apps/api/src/inventory/supplier-sync.service.ts` (`apply`, `rollback`, `readVerified`)  |
| Tax scope, address error         | `apps/api/src/checkout/tax.ts` (`TaxRequest.scope`, `TaxAddressError`), `stripe-tax.ts`  |
| Tax failure in checkout          | `apps/api/src/checkout/checkout.service.ts` (`quote`, `calculateTax`, `assertPlaceable`) |
| Rate limits                      | `apps/api/src/checkout/checkout.controller.ts`                                           |

API change for the storefront (M8): the checkout view has a new field, `taxError`: `null`, `'TAX_ADDRESS_INVALID'` or `'TAX_UNAVAILABLE'`. When it is set, `taxMinor` and `totalMinor` are null.

## Properties, and the test that holds each one

| Property                                                                                            | Test                                                                                    |
| --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| A partial product update changes only the fields sent: status stays, categories stay                | `products.test.ts` › a partial update touches only the fields sent                      |
| A sync file changed after its preview is never applied; the run is FAILED, no ledger rows           | `supplier-sync.test.ts` › refuses to apply a stored file that changed after the preview |
| Two checkouts never share a Stripe Tax calculation                                                  | `stripe-tax.test.ts` › never shares a calculation between two checkouts                 |
| An address Stripe can't tax becomes `TaxAddressError`; other failures pass through                  | `stripe-tax.test.ts` › reports an address Stripe cannot tax                             |
| A tax outage leaves the checkout viewable, places no order (503), and recovers on the same checkout | `payments.test.ts` › an outage leaves the checkout viewable                             |
| A bad tax address is a 422 the shopper can fix                                                      | `payments.test.ts` › an address the provider cannot tax                                 |
| Cart writes over the limit get 429 and change nothing; reads have their own budget                  | `checkout.test.ts` › cart writes past the window get 429                                |
| Checkout start and update share one write budget                                                    | `checkout.test.ts` › checkout start and update share one write budget                   |

There is no test for finding 2 (lock order). A deadlock test would need two
transactions stopped at exact points and would be flaky. The rule is
enforced by review instead: **every statement that locks `inventory_levels`
locks them in id order.** Use `grep "FOR UPDATE"` to check it. The existing
sync, rollback, reservation and payment suites run against the changed code.

## Decisions worth knowing

- **Rate limits are per IP and set high.** A shopper on shared NAT, such as a workshop or an office, must not get blocked. The limits stop scripts, not people. In production the API must see the real client IP: set Express `trust proxy` behind the load balancer. This belongs to the pre-launch pass.
- **A tax failure does not hide the checkout.** The shopper still sees lines, shipping and the hold timer, and can edit the address. Only the order is refused. No total is shown without tax: showing a total that would change at payment is worse than showing none.
- **No tax fallback.** When Stripe Tax is down, we never charge zero or an estimate. Collecting the wrong tax is a compliance problem, and 503 is the honest answer.

## Known gaps, still deferred

- An order total below Stripe's minimum charge ($0.50) fails at payment creation with a 502 each time. The catalogue has no items that cheap. A minimum-order check belongs with discount codes in M7, because only a discount can push a real order that low.
- The rate limiter trusts `request.ip`. See the trust-proxy note above (pre-launch).
- Everything listed as deferred in payments.md, inventory.md and cart-checkout.md is unchanged.
