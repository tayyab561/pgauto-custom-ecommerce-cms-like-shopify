-- M3: media library (assets + generated derivatives) and CSV import runs.
--
-- product_images changes from carrying its own storage_key to referencing a
-- media_asset. The table is empty at this point (images were never populated
-- in M1/M2), so the columns are replaced outright rather than backfilled.

-- CreateEnum
CREATE TYPE "media_status" AS ENUM ('PENDING', 'READY', 'FAILED');

-- CreateEnum
CREATE TYPE "import_status" AS ENUM ('ANALYZING', 'PREVIEW_READY', 'APPLYING', 'APPLIED', 'FAILED');

-- CreateTable
CREATE TABLE "media_assets" (
    "id" TEXT NOT NULL,
    "storage_key" TEXT NOT NULL,
    "filename" TEXT NOT NULL,
    "mime_type" TEXT NOT NULL,
    "bytes" INTEGER NOT NULL,
    "width" INTEGER,
    "height" INTEGER,
    "checksum" TEXT NOT NULL,
    "alt" TEXT,
    "folder" TEXT NOT NULL DEFAULT '/',
    "status" "media_status" NOT NULL DEFAULT 'PENDING',
    "failure_note" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "media_assets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "media_derivatives" (
    "id" TEXT NOT NULL,
    "media_asset_id" TEXT NOT NULL,
    "format" TEXT NOT NULL,
    "width" INTEGER NOT NULL,
    "height" INTEGER NOT NULL,
    "storage_key" TEXT NOT NULL,
    "bytes" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "media_derivatives_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "import_runs" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'products',
    "status" "import_status" NOT NULL DEFAULT 'ANALYZING',
    "filename" TEXT NOT NULL,
    "storage_key" TEXT NOT NULL,
    "total_rows" INTEGER NOT NULL DEFAULT 0,
    "create_count" INTEGER NOT NULL DEFAULT 0,
    "update_count" INTEGER NOT NULL DEFAULT 0,
    "error_count" INTEGER NOT NULL DEFAULT 0,
    "report" JSONB,
    "failure_note" TEXT,
    "actor_id" TEXT,
    "actor_email" TEXT,
    "applied_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "import_runs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "media_assets_storage_key_key" ON "media_assets"("storage_key");
CREATE INDEX "media_assets_checksum_idx" ON "media_assets"("checksum");
CREATE INDEX "media_assets_folder_idx" ON "media_assets"("folder");
CREATE INDEX "media_assets_status_idx" ON "media_assets"("status");

-- CreateIndex
CREATE UNIQUE INDEX "media_derivatives_storage_key_key" ON "media_derivatives"("storage_key");
CREATE INDEX "media_derivatives_media_asset_id_idx" ON "media_derivatives"("media_asset_id");
CREATE UNIQUE INDEX "media_derivatives_media_asset_id_format_width_key" ON "media_derivatives"("media_asset_id", "format", "width");

-- CreateIndex
CREATE INDEX "import_runs_status_created_at_idx" ON "import_runs"("status", "created_at");

-- AlterTable: product_images now references a media asset
ALTER TABLE "product_images" DROP COLUMN "storage_key",
DROP COLUMN "alt",
DROP COLUMN "width",
DROP COLUMN "height",
ADD COLUMN "media_asset_id" TEXT NOT NULL;

-- CreateIndex
CREATE INDEX "product_images_media_asset_id_idx" ON "product_images"("media_asset_id");
CREATE UNIQUE INDEX "product_images_product_id_media_asset_id_key" ON "product_images"("product_id", "media_asset_id");

-- AddForeignKey
ALTER TABLE "media_derivatives" ADD CONSTRAINT "media_derivatives_media_asset_id_fkey" FOREIGN KEY ("media_asset_id") REFERENCES "media_assets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_images" ADD CONSTRAINT "product_images_media_asset_id_fkey" FOREIGN KEY ("media_asset_id") REFERENCES "media_assets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
