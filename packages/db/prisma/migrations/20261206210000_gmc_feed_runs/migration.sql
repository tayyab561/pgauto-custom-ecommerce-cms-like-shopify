-- M9: Google Merchant Center feed runs (docs/modules/gmc-feed.md).
-- One row per generation; the XML and item list live in object storage.

-- CreateEnum
CREATE TYPE "feed_run_status" AS ENUM ('PUBLISHED', 'HALTED', 'UNCHANGED', 'FAILED');

-- CreateTable
CREATE TABLE "feed_runs" (
    "id" TEXT NOT NULL,
    "status" "feed_run_status" NOT NULL,
    "trigger" TEXT NOT NULL,
    "item_count" INTEGER NOT NULL DEFAULT 0,
    "excluded_count" INTEGER NOT NULL DEFAULT 0,
    "warning_count" INTEGER NOT NULL DEFAULT 0,
    "added_count" INTEGER NOT NULL DEFAULT 0,
    "removed_count" INTEGER NOT NULL DEFAULT 0,
    "changed_count" INTEGER NOT NULL DEFAULT 0,
    "anomalies" JSONB,
    "report" JSONB,
    "storage_key" TEXT,
    "items_key" TEXT,
    "checksum" TEXT,
    "bytes" INTEGER,
    "failure_note" TEXT,
    "compared_with_id" TEXT,
    "actor_id" TEXT,
    "actor_email" TEXT,
    "published_at" TIMESTAMP(3),
    "acknowledged_at" TIMESTAMP(3),
    "acknowledged_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "feed_runs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "feed_runs_status_published_at_idx" ON "feed_runs"("status", "published_at");

-- CreateIndex
CREATE INDEX "feed_runs_created_at_idx" ON "feed_runs"("created_at");

-- Invariants the service also keeps.
ALTER TABLE "feed_runs"
  ADD CONSTRAINT "feed_runs_counts_non_negative"
  CHECK (
    "item_count" >= 0 AND "excluded_count" >= 0 AND "warning_count" >= 0
    AND "added_count" >= 0 AND "removed_count" >= 0 AND "changed_count" >= 0
  ),
  -- Only a published run has a publish time, and every published run had one.
  ADD CONSTRAINT "feed_runs_published_at_matches_status"
  CHECK (("status" = 'PUBLISHED') = ("published_at" IS NOT NULL)),
  -- An acknowledgement is a publish of a halted run: it names who did it.
  ADD CONSTRAINT "feed_runs_acknowledgement_is_a_publish"
  CHECK (
    ("acknowledged_at" IS NULL AND "acknowledged_by" IS NULL)
    OR ("acknowledged_at" IS NOT NULL AND "acknowledged_by" IS NOT NULL AND "status" = 'PUBLISHED')
  ),
  -- UNCHANGED and FAILED runs store no feed.
  ADD CONSTRAINT "feed_runs_files_only_for_built_feeds"
  CHECK ("status" IN ('PUBLISHED', 'HALTED') OR ("storage_key" IS NULL AND "items_key" IS NULL));
