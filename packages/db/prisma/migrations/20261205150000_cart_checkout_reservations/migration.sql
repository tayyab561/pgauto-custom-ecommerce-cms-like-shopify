-- M5: cart + checkout. Quantity rules on products (materialized into
-- variant_availability), resumable checkouts, inventory reservations, and
-- rule-based shipping rates. See docs/modules/cart-checkout.md.

-- CreateEnum
CREATE TYPE "checkout_status" AS ENUM ('OPEN', 'COMPLETED');

-- CreateEnum
CREATE TYPE "reservation_status" AS ENUM ('ACTIVE', 'RELEASED', 'COMMITTED');

-- CreateEnum
CREATE TYPE "shipping_rate_kind" AS ENUM ('FLAT', 'WEIGHT', 'PRICE');

-- AlterEnum
ALTER TYPE "cart_status" ADD VALUE 'MERGED';

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "shipping_method" TEXT,
ADD COLUMN     "tax_provider" TEXT,
ADD COLUMN     "tax_reference" TEXT;

-- AlterTable
ALTER TABLE "products" ADD COLUMN     "min_order_quantity" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "order_quantity_step" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "variant_availability" ADD COLUMN     "min_quantity" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "quantity_step" INTEGER NOT NULL DEFAULT 1;

-- CreateTable
CREATE TABLE "checkouts" (
    "id" TEXT NOT NULL,
    "cart_id" TEXT NOT NULL,
    "status" "checkout_status" NOT NULL DEFAULT 'OPEN',
    "email" TEXT,
    "shipping_address" JSONB,
    "billing_address" JSONB,
    "shipping_rate_id" TEXT,
    "order_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "checkouts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "inventory_reservations" (
    "id" TEXT NOT NULL,
    "checkout_id" TEXT NOT NULL,
    "order_id" TEXT,
    "inventory_level_id" TEXT NOT NULL,
    "variant_id" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "status" "reservation_status" NOT NULL DEFAULT 'ACTIVE',
    "expires_at" TIMESTAMP(3) NOT NULL,
    "released_at" TIMESTAMP(3),
    "release_reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "inventory_reservations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shipping_rates" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" "shipping_rate_kind" NOT NULL,
    "amount_minor" INTEGER NOT NULL,
    "currency" VARCHAR(3) NOT NULL DEFAULT 'USD',
    "min_subtotal_minor" INTEGER,
    "max_subtotal_minor" INTEGER,
    "min_weight_grams" INTEGER,
    "max_weight_grams" INTEGER,
    "free_over_minor" INTEGER,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "position" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "shipping_rates_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "checkouts_cart_id_key" ON "checkouts"("cart_id");

-- CreateIndex
CREATE UNIQUE INDEX "checkouts_order_id_key" ON "checkouts"("order_id");

-- CreateIndex
CREATE INDEX "checkouts_shipping_rate_id_idx" ON "checkouts"("shipping_rate_id");

-- CreateIndex
CREATE INDEX "checkouts_status_updated_at_idx" ON "checkouts"("status", "updated_at");

-- CreateIndex
CREATE INDEX "inventory_reservations_checkout_id_status_idx" ON "inventory_reservations"("checkout_id", "status");

-- CreateIndex
CREATE INDEX "inventory_reservations_order_id_idx" ON "inventory_reservations"("order_id");

-- CreateIndex
CREATE INDEX "inventory_reservations_status_expires_at_idx" ON "inventory_reservations"("status", "expires_at");

-- CreateIndex
CREATE INDEX "inventory_reservations_inventory_level_id_idx" ON "inventory_reservations"("inventory_level_id");

-- CreateIndex
CREATE INDEX "inventory_reservations_variant_id_idx" ON "inventory_reservations"("variant_id");

-- CreateIndex
CREATE INDEX "shipping_rates_is_active_position_idx" ON "shipping_rates"("is_active", "position");

-- AddForeignKey
ALTER TABLE "checkouts" ADD CONSTRAINT "checkouts_cart_id_fkey" FOREIGN KEY ("cart_id") REFERENCES "carts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "checkouts" ADD CONSTRAINT "checkouts_shipping_rate_id_fkey" FOREIGN KEY ("shipping_rate_id") REFERENCES "shipping_rates"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "checkouts" ADD CONSTRAINT "checkouts_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_reservations" ADD CONSTRAINT "inventory_reservations_checkout_id_fkey" FOREIGN KEY ("checkout_id") REFERENCES "checkouts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_reservations" ADD CONSTRAINT "inventory_reservations_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_reservations" ADD CONSTRAINT "inventory_reservations_inventory_level_id_fkey" FOREIGN KEY ("inventory_level_id") REFERENCES "inventory_levels"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_reservations" ADD CONSTRAINT "inventory_reservations_variant_id_fkey" FOREIGN KEY ("variant_id") REFERENCES "variants"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Invariants the application relies on, held by the database as well.
ALTER TABLE "products"
  ADD CONSTRAINT "products_quantity_rule_positive"
  CHECK ("min_order_quantity" >= 1 AND "order_quantity_step" >= 1);

ALTER TABLE "variant_availability"
  ADD CONSTRAINT "variant_availability_quantity_rule_positive"
  CHECK ("min_quantity" >= 1 AND "quantity_step" >= 1);

ALTER TABLE "inventory_reservations"
  ADD CONSTRAINT "inventory_reservations_quantity_positive" CHECK ("quantity" > 0),
  ADD CONSTRAINT "inventory_reservations_released_consistent"
  CHECK (("status" = 'RELEASED') = ("released_at" IS NOT NULL));

ALTER TABLE "shipping_rates"
  ADD CONSTRAINT "shipping_rates_amounts_nonnegative"
  CHECK (
    "amount_minor" >= 0
    AND COALESCE("min_subtotal_minor", 0) >= 0
    AND COALESCE("max_subtotal_minor", 0) >= 0
    AND COALESCE("min_weight_grams", 0) >= 0
    AND COALESCE("max_weight_grams", 0) >= 0
    AND COALESCE("free_over_minor", 0) >= 0
  );

ALTER TABLE "orders"
  ADD CONSTRAINT "orders_amounts_nonnegative"
  CHECK (
    "subtotal_minor" >= 0 AND "discount_minor" >= 0 AND "shipping_minor" >= 0
    AND "tax_minor" >= 0 AND "total_minor" >= 0
  );

ALTER TABLE "order_lines"
  ADD CONSTRAINT "order_lines_quantity_positive" CHECK ("quantity" > 0 AND "unit_price_minor" >= 0);

ALTER TABLE "cart_lines"
  ADD CONSTRAINT "cart_lines_quantity_positive" CHECK ("quantity" > 0 AND "unit_price_minor" >= 0);
