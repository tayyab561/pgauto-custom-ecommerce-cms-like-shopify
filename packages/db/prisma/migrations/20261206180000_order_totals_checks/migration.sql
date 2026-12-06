-- Hardening pass 3: an order's money adds up, in the database as well as in
-- packages/shared/src/checkout/rules.ts (orderTotals). Every order is written
-- once, by CheckoutService.placeOrder, from the server's own pricing; these
-- stop any later write (a script, a bug, a hand edit) from leaving an order
-- whose total is not what its parts say, or a line whose total is not
-- quantity × unit price. Existing rows were checked before adding them.

ALTER TABLE "orders"
  ADD CONSTRAINT "orders_totals_add_up"
  CHECK (
    "discount_minor" <= "subtotal_minor"
    AND "total_minor"::bigint
      = "subtotal_minor"::bigint - "discount_minor" + "shipping_minor" + "tax_minor"
  );

ALTER TABLE "order_lines"
  ADD CONSTRAINT "order_lines_total_is_quantity_times_price"
  CHECK ("total_minor"::bigint = "quantity"::bigint * "unit_price_minor");
