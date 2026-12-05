-- M6: payments (Stripe). Exactly-once webhook intake, SALE ledger rows that
-- commit reservations, Stripe Tax transaction reference, payment uniqueness.
-- See docs/modules/payments.md.

-- AlterEnum
ALTER TYPE "inventory_ledger_reason" ADD VALUE 'SALE';

-- DropIndex
DROP INDEX "payments_gateway_gateway_payment_id_idx";

-- AlterTable
ALTER TABLE "inventory_ledger_entries" ADD COLUMN     "order_id" TEXT;

-- AlterTable
ALTER TABLE "inventory_reservations" ADD COLUMN     "committed_at" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "paid_at" TIMESTAMP(3),
ADD COLUMN     "tax_transaction_reference" TEXT;

-- CreateTable
CREATE TABLE "payment_webhook_events" (
    "id" TEXT NOT NULL,
    "gateway" TEXT NOT NULL,
    "event_id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "gateway_payment_id" TEXT,
    "order_id" TEXT,
    "outcome" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payment_webhook_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "payment_webhook_events_order_id_idx" ON "payment_webhook_events"("order_id");

-- CreateIndex
CREATE UNIQUE INDEX "payment_webhook_events_gateway_event_id_key" ON "payment_webhook_events"("gateway", "event_id");

-- CreateIndex
CREATE INDEX "inventory_ledger_entries_order_id_idx" ON "inventory_ledger_entries"("order_id");

-- CreateIndex
CREATE UNIQUE INDEX "payments_gateway_gateway_payment_id_key" ON "payments"("gateway", "gateway_payment_id");

-- CreateIndex
CREATE INDEX "refunds_status_created_at_idx" ON "refunds"("status", "created_at");

-- Invariants the application relies on, held by the database as well.

-- A committed reservation says when; only committed ones do.
ALTER TABLE "inventory_reservations"
  ADD CONSTRAINT "inventory_reservations_committed_consistent"
  CHECK (("status" = 'COMMITTED') = ("committed_at" IS NOT NULL));

-- A SALE row always names its order, and only SALE rows do. Compared as text:
-- the enum value was added above and can't be referenced as a literal in the
-- same transaction.
ALTER TABLE "inventory_ledger_entries"
  ADD CONSTRAINT "inventory_ledger_entries_sale_has_order"
  CHECK (("reason"::text = 'SALE') = ("order_id" IS NOT NULL));

ALTER TABLE "payments"
  ADD CONSTRAINT "payments_amount_positive" CHECK ("amount_minor" > 0);

ALTER TABLE "refunds"
  ADD CONSTRAINT "refunds_amount_positive" CHECK ("amount_minor" > 0);

-- An order is PAID only with a payment time (and keeps it if later refunded
-- or fulfilled); a PENDING order has none.
ALTER TABLE "orders"
  ADD CONSTRAINT "orders_paid_at_consistent"
  CHECK ("status" <> 'PAID' OR "paid_at" IS NOT NULL);
