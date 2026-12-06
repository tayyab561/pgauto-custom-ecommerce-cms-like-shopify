-- Pre-launch pass (ADR 0004): which store this database belongs to.
-- One row at most (id = 1), written once at first boot by StoreIdentityService.
-- Named store_key, not store_id: this is a deployment marker, not tenancy
-- (store_id stays reserved for the v3 multi-tenancy retrofit, data-model.md).
CREATE TABLE "store_identity" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "store_key" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "store_identity_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "store_identity_single_row" CHECK ("id" = 1),
    CONSTRAINT "store_identity_store_key_format" CHECK ("store_key" ~ '^[a-z0-9][a-z0-9-]{1,31}$')
);
