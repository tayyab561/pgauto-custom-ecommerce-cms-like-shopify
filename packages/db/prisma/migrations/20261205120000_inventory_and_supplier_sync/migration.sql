-- M4: inventory ledger, supplier mapping profiles, supplier sync runs, and the
-- materialized variant availability snapshot. Locations gain an owning
-- supplier. See docs/modules/inventory.md.

-- CreateEnum
CREATE TYPE "inventory_ledger_reason" AS ENUM ('OPENING', 'ADJUSTMENT', 'SUPPLIER_SYNC', 'SYNC_ROLLBACK');

-- CreateEnum
CREATE TYPE "supplier_sync_status" AS ENUM ('ANALYZING', 'PREVIEW_READY', 'HALTED', 'APPLYING', 'APPLIED', 'ROLLING_BACK', 'ROLLED_BACK', 'FAILED');

-- CreateEnum
CREATE TYPE "availability_status" AS ENUM ('IN_STOCK', 'OUT_OF_STOCK', 'UNAVAILABLE');

-- AlterTable
ALTER TABLE "locations" ADD COLUMN     "supplier_id" TEXT;

-- CreateTable
CREATE TABLE "inventory_ledger_entries" (
    "id" TEXT NOT NULL,
    "inventory_item_id" TEXT NOT NULL,
    "variant_id" TEXT NOT NULL,
    "sku" TEXT NOT NULL,
    "location_id" TEXT NOT NULL,
    "location_code" TEXT NOT NULL,
    "delta" INTEGER NOT NULL,
    "on_hand_after" INTEGER NOT NULL,
    "reason" "inventory_ledger_reason" NOT NULL,
    "sync_run_id" TEXT,
    "reverses_entry_id" TEXT,
    "note" TEXT,
    "actor_type" "actor_type" NOT NULL,
    "actor_id" TEXT,
    "actor_email" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "inventory_ledger_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supplier_mapping_profiles" (
    "id" TEXT NOT NULL,
    "supplier_id" TEXT NOT NULL,
    "config" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "supplier_mapping_profiles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supplier_sync_runs" (
    "id" TEXT NOT NULL,
    "supplier_id" TEXT NOT NULL,
    "status" "supplier_sync_status" NOT NULL DEFAULT 'ANALYZING',
    "filename" TEXT NOT NULL,
    "storage_key" TEXT NOT NULL,
    "checksum" TEXT NOT NULL,
    "total_rows" INTEGER NOT NULL DEFAULT 0,
    "matched_count" INTEGER NOT NULL DEFAULT 0,
    "unmatched_count" INTEGER NOT NULL DEFAULT 0,
    "changed_count" INTEGER NOT NULL DEFAULT 0,
    "excluded_count" INTEGER NOT NULL DEFAULT 0,
    "error_count" INTEGER NOT NULL DEFAULT 0,
    "missing_count" INTEGER NOT NULL DEFAULT 0,
    "anomalies" JSONB,
    "report" JSONB,
    "failure_note" TEXT,
    "actor_id" TEXT,
    "actor_email" TEXT,
    "applied_at" TIMESTAMP(3),
    "rolled_back_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "supplier_sync_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "variant_availability" (
    "variant_id" TEXT NOT NULL,
    "status" "availability_status" NOT NULL,
    "available_quantity" INTEGER NOT NULL,
    "locations" JSONB NOT NULL,
    "price_minor" INTEGER NOT NULL,
    "compare_at_minor" INTEGER,
    "currency" VARCHAR(3) NOT NULL,
    "refreshed_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "variant_availability_pkey" PRIMARY KEY ("variant_id")
);

-- CreateIndex
CREATE INDEX "inventory_ledger_entries_inventory_item_id_location_id_crea_idx" ON "inventory_ledger_entries"("inventory_item_id", "location_id", "created_at");

-- CreateIndex
CREATE INDEX "inventory_ledger_entries_variant_id_created_at_idx" ON "inventory_ledger_entries"("variant_id", "created_at");

-- CreateIndex
CREATE INDEX "inventory_ledger_entries_sync_run_id_idx" ON "inventory_ledger_entries"("sync_run_id");

-- CreateIndex
CREATE UNIQUE INDEX "supplier_mapping_profiles_supplier_id_key" ON "supplier_mapping_profiles"("supplier_id");

-- CreateIndex
CREATE INDEX "supplier_sync_runs_supplier_id_created_at_idx" ON "supplier_sync_runs"("supplier_id", "created_at");

-- CreateIndex
CREATE INDEX "supplier_sync_runs_status_created_at_idx" ON "supplier_sync_runs"("status", "created_at");

-- CreateIndex
CREATE INDEX "variant_availability_status_idx" ON "variant_availability"("status");

-- CreateIndex
CREATE INDEX "locations_supplier_id_idx" ON "locations"("supplier_id");

-- AddForeignKey
ALTER TABLE "locations" ADD CONSTRAINT "locations_supplier_id_fkey" FOREIGN KEY ("supplier_id") REFERENCES "suppliers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_mapping_profiles" ADD CONSTRAINT "supplier_mapping_profiles_supplier_id_fkey" FOREIGN KEY ("supplier_id") REFERENCES "suppliers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_sync_runs" ADD CONSTRAINT "supplier_sync_runs_supplier_id_fkey" FOREIGN KEY ("supplier_id") REFERENCES "suppliers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "variant_availability" ADD CONSTRAINT "variant_availability_variant_id_fkey" FOREIGN KEY ("variant_id") REFERENCES "variants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Hand-written constraints (Prisma cannot express these)
-- ---------------------------------------------------------------------------

-- Stock can never go negative, whatever path writes it.
ALTER TABLE "inventory_levels" ADD CONSTRAINT "inventory_levels_on_hand_nonnegative" CHECK ("on_hand" >= 0);
ALTER TABLE "inventory_levels" ADD CONSTRAINT "inventory_levels_reserved_nonnegative" CHECK ("reserved" >= 0);
ALTER TABLE "variant_availability" ADD CONSTRAINT "variant_availability_quantity_nonnegative" CHECK ("available_quantity" >= 0);

ALTER TABLE "inventory_ledger_entries" ADD CONSTRAINT "inventory_ledger_entries_on_hand_after_nonnegative" CHECK ("on_hand_after" >= 0);
-- Only an opening balance may record a zero change.
ALTER TABLE "inventory_ledger_entries" ADD CONSTRAINT "inventory_ledger_entries_delta_nonzero" CHECK ("delta" <> 0 OR "reason" = 'OPENING');
-- Sync and rollback rows always name their run; nothing else may.
ALTER TABLE "inventory_ledger_entries" ADD CONSTRAINT "inventory_ledger_entries_sync_run_matches_reason" CHECK (
    ("reason" IN ('SUPPLIER_SYNC', 'SYNC_ROLLBACK')) = ("sync_run_id" IS NOT NULL)
);

-- The ledger is append-only, exactly like audit_logs
-- (20261205090000_audit_log_append_only): UPDATE, DELETE and TRUNCATE fail on
-- every connection, the application's included.
CREATE OR REPLACE FUNCTION inventory_ledger_reject_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'inventory_ledger_entries is append-only: % is not allowed', TG_OP
        USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER inventory_ledger_no_update_or_delete
    BEFORE UPDATE OR DELETE ON "inventory_ledger_entries"
    FOR EACH ROW EXECUTE FUNCTION inventory_ledger_reject_change();

CREATE TRIGGER inventory_ledger_no_truncate
    BEFORE TRUNCATE ON "inventory_ledger_entries"
    FOR EACH STATEMENT EXECUTE FUNCTION inventory_ledger_reject_change();

-- Supplier isolation, enforced below the application: a ledger row written by
-- a sync run (or its rollback) must be at a location owned by that run's
-- supplier. Every stock change writes a ledger row in the same transaction,
-- so a matcher bug that aimed supplier A's file at supplier B's warehouse
-- rolls the whole apply back here.
CREATE OR REPLACE FUNCTION inventory_ledger_check_supplier_location() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    run_supplier TEXT;
    location_supplier TEXT;
BEGIN
    IF NEW.sync_run_id IS NULL THEN
        RETURN NEW;
    END IF;
    SELECT supplier_id INTO run_supplier FROM supplier_sync_runs WHERE id = NEW.sync_run_id;
    SELECT supplier_id INTO location_supplier FROM locations WHERE id = NEW.location_id;
    IF run_supplier IS NULL OR location_supplier IS NULL OR run_supplier <> location_supplier THEN
        RAISE EXCEPTION 'sync run % may not write stock at location % (owned by another supplier or none)',
            NEW.sync_run_id, NEW.location_code
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER inventory_ledger_supplier_location
    BEFORE INSERT ON "inventory_ledger_entries"
    FOR EACH ROW EXECUTE FUNCTION inventory_ledger_check_supplier_location();
