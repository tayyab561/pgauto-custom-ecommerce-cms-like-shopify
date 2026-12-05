-- M7: orders + fulfillment (docs/modules/orders.md).
-- Discount codes and their redemptions, staff and dashboard refunds with tax
-- reversals, disputes, the transactional email outbox, customer one-time
-- tokens (password reset, email verification), the RESTOCK ledger reason.

-- CreateEnum
CREATE TYPE "refund_kind" AS ENUM ('SYSTEM', 'STAFF', 'DASHBOARD');

-- CreateEnum
CREATE TYPE "discount_kind" AS ENUM ('PERCENTAGE', 'FIXED');

-- CreateEnum
CREATE TYPE "email_status" AS ENUM ('PENDING', 'SENT', 'FAILED');

-- CreateEnum
CREATE TYPE "customer_token_purpose" AS ENUM ('PASSWORD_RESET', 'EMAIL_VERIFICATION');

-- AlterEnum
ALTER TYPE "inventory_ledger_reason" ADD VALUE 'RESTOCK';

-- DropIndex
DROP INDEX "orders_customer_id_idx";

-- AlterTable
ALTER TABLE "checkouts" ADD COLUMN     "discount_code_id" TEXT;

-- AlterTable
ALTER TABLE "customers" ADD COLUMN     "email_verified_at" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "cancelled_at" TIMESTAMP(3),
ADD COLUMN     "discount_code" TEXT,
ADD COLUMN     "fulfilled_at" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "refunds" ADD COLUMN     "idempotency_key" TEXT,
ADD COLUMN     "kind" "refund_kind" NOT NULL DEFAULT 'SYSTEM',
ADD COLUMN     "note" TEXT,
ADD COLUMN     "requested_by_id" TEXT,
ADD COLUMN     "reverses_tax" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "tax_reversal_reference" TEXT;

-- AlterTable
ALTER TABLE "shipments" ADD COLUMN     "cancelled_at" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "payment_disputes" (
    "id" TEXT NOT NULL,
    "payment_id" TEXT NOT NULL,
    "order_id" TEXT NOT NULL,
    "gateway_dispute_id" TEXT NOT NULL,
    "amount_minor" INTEGER NOT NULL,
    "currency" VARCHAR(3) NOT NULL DEFAULT 'USD',
    "reason" TEXT,
    "status" TEXT NOT NULL,
    "closed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payment_disputes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "discount_codes" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "description" TEXT,
    "kind" "discount_kind" NOT NULL,
    "value" INTEGER NOT NULL,
    "currency" VARCHAR(3) NOT NULL DEFAULT 'USD',
    "min_subtotal_minor" INTEGER,
    "usage_limit" INTEGER,
    "starts_at" TIMESTAMP(3),
    "ends_at" TIMESTAMP(3),
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "discount_codes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "discount_redemptions" (
    "id" TEXT NOT NULL,
    "discount_code_id" TEXT NOT NULL,
    "order_id" TEXT NOT NULL,
    "amount_minor" INTEGER NOT NULL,
    "currency" VARCHAR(3) NOT NULL DEFAULT 'USD',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "discount_redemptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "email_outbox" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "dedupe_key" TEXT NOT NULL,
    "to_address" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "text_body" TEXT,
    "html_body" TEXT,
    "sensitive" BOOLEAN NOT NULL DEFAULT false,
    "order_id" TEXT,
    "status" "email_status" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_error" TEXT,
    "provider_message_id" TEXT,
    "sent_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "email_outbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_tokens" (
    "id" TEXT NOT NULL,
    "customer_id" TEXT NOT NULL,
    "purpose" "customer_token_purpose" NOT NULL,
    "token_hash" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "used_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "customer_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "payment_disputes_gateway_dispute_id_key" ON "payment_disputes"("gateway_dispute_id");

-- CreateIndex
CREATE INDEX "payment_disputes_payment_id_idx" ON "payment_disputes"("payment_id");

-- CreateIndex
CREATE INDEX "payment_disputes_order_id_idx" ON "payment_disputes"("order_id");

-- CreateIndex
CREATE INDEX "payment_disputes_status_created_at_idx" ON "payment_disputes"("status", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "discount_codes_code_key" ON "discount_codes"("code");

-- CreateIndex
CREATE INDEX "discount_codes_is_active_idx" ON "discount_codes"("is_active");

-- CreateIndex
CREATE UNIQUE INDEX "discount_redemptions_order_id_key" ON "discount_redemptions"("order_id");

-- CreateIndex
CREATE INDEX "discount_redemptions_discount_code_id_idx" ON "discount_redemptions"("discount_code_id");

-- CreateIndex
CREATE UNIQUE INDEX "email_outbox_dedupe_key_key" ON "email_outbox"("dedupe_key");

-- CreateIndex
CREATE INDEX "email_outbox_status_next_attempt_at_idx" ON "email_outbox"("status", "next_attempt_at");

-- CreateIndex
CREATE INDEX "email_outbox_order_id_idx" ON "email_outbox"("order_id");

-- CreateIndex
CREATE UNIQUE INDEX "customer_tokens_token_hash_key" ON "customer_tokens"("token_hash");

-- CreateIndex
CREATE INDEX "customer_tokens_customer_id_purpose_idx" ON "customer_tokens"("customer_id", "purpose");

-- CreateIndex
CREATE INDEX "checkouts_discount_code_id_idx" ON "checkouts"("discount_code_id");

-- CreateIndex
CREATE INDEX "orders_customer_id_placed_at_idx" ON "orders"("customer_id", "placed_at");

-- CreateIndex
CREATE INDEX "orders_placed_at_idx" ON "orders"("placed_at");

-- CreateIndex
CREATE UNIQUE INDEX "refunds_idempotency_key_key" ON "refunds"("idempotency_key");

-- CreateIndex
CREATE INDEX "refunds_gateway_refund_id_idx" ON "refunds"("gateway_refund_id");

-- AddForeignKey
ALTER TABLE "payment_disputes" ADD CONSTRAINT "payment_disputes_payment_id_fkey" FOREIGN KEY ("payment_id") REFERENCES "payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_disputes" ADD CONSTRAINT "payment_disputes_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "checkouts" ADD CONSTRAINT "checkouts_discount_code_id_fkey" FOREIGN KEY ("discount_code_id") REFERENCES "discount_codes"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "discount_redemptions" ADD CONSTRAINT "discount_redemptions_discount_code_id_fkey" FOREIGN KEY ("discount_code_id") REFERENCES "discount_codes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "discount_redemptions" ADD CONSTRAINT "discount_redemptions_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_tokens" ADD CONSTRAINT "customer_tokens_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Invariants the service layer relies on, held by the database as well.
-- ---------------------------------------------------------------------------

-- SALE and RESTOCK rows name their order; no other row does. Compared as text:
-- RESTOCK was added above and can't be used as a literal in this transaction.
ALTER TABLE "inventory_ledger_entries" DROP CONSTRAINT "inventory_ledger_entries_sale_has_order";
ALTER TABLE "inventory_ledger_entries"
  ADD CONSTRAINT "inventory_ledger_entries_order_rows_have_order"
  CHECK (("reason"::text IN ('SALE', 'RESTOCK')) = ("order_id" IS NOT NULL));

-- Codes are stored upper case from a small alphabet, so matching by
-- upper(input) is exact and a code can't hide look-alike characters.
ALTER TABLE "discount_codes"
  ADD CONSTRAINT "discount_codes_code_format" CHECK ("code" ~ '^[A-Z0-9_-]{3,40}$'),
  ADD CONSTRAINT "discount_codes_value_valid"
  CHECK ("value" > 0 AND ("kind" <> 'PERCENTAGE' OR "value" <= 10000)),
  ADD CONSTRAINT "discount_codes_limits_valid"
  CHECK (
    ("min_subtotal_minor" IS NULL OR "min_subtotal_minor" >= 0)
    AND ("usage_limit" IS NULL OR "usage_limit" > 0)
    AND ("starts_at" IS NULL OR "ends_at" IS NULL OR "starts_at" < "ends_at")
  );

ALTER TABLE "discount_redemptions"
  ADD CONSTRAINT "discount_redemptions_amount_positive" CHECK ("amount_minor" > 0);

-- Orders cancelled before M7 get a cancellation time from their last update.
UPDATE "orders" SET "cancelled_at" = "updated_at" WHERE "status" = 'CANCELLED' AND "cancelled_at" IS NULL;
UPDATE "orders" SET "fulfilled_at" = "updated_at" WHERE "status" = 'FULFILLED' AND "fulfilled_at" IS NULL;

-- An order's discount and its code snapshot come together.
ALTER TABLE "orders"
  ADD CONSTRAINT "orders_discount_has_code"
  CHECK (("discount_minor" > 0) = ("discount_code" IS NOT NULL)),
  ADD CONSTRAINT "orders_fulfilled_at_consistent"
  CHECK ("status" <> 'FULFILLED' OR "fulfilled_at" IS NOT NULL),
  ADD CONSTRAINT "orders_cancelled_at_consistent"
  CHECK ("status" <> 'CANCELLED' OR "cancelled_at" IS NOT NULL);

-- A staff refund always says who asked and carries its idempotency key.
ALTER TABLE "refunds"
  ADD CONSTRAINT "refunds_staff_attributed"
  CHECK ("kind" <> 'STAFF' OR ("requested_by_id" IS NOT NULL AND "idempotency_key" IS NOT NULL)),
  ADD CONSTRAINT "refunds_reversal_only_when_due"
  CHECK ("tax_reversal_reference" IS NULL OR "reverses_tax");

ALTER TABLE "payment_disputes"
  ADD CONSTRAINT "payment_disputes_amount_nonnegative" CHECK ("amount_minor" >= 0);

ALTER TABLE "shipments"
  ADD CONSTRAINT "shipments_status_times"
  CHECK (
    ("status" <> 'SHIPPED' OR "shipped_at" IS NOT NULL)
    AND ("status" <> 'DELIVERED' OR ("shipped_at" IS NOT NULL AND "delivered_at" IS NOT NULL))
    AND (("status" = 'CANCELLED') = ("cancelled_at" IS NOT NULL))
  );

ALTER TABLE "shipment_lines"
  ADD CONSTRAINT "shipment_lines_quantity_positive" CHECK ("quantity" > 0);

ALTER TABLE "email_outbox"
  ADD CONSTRAINT "email_outbox_sent_consistent"
  CHECK ((("status" = 'SENT') = ("sent_at" IS NOT NULL)) AND "attempts" >= 0);
