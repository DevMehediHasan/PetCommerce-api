-- B5a-2: optimistic-lock versions, first publish time, media detach time, revalidation outbox.

-- AlterTable
ALTER TABLE "attributes" ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "brands" ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "categories" ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "media" ADD COLUMN     "detached_at" TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "products" ADD COLUMN     "published_at" TIMESTAMPTZ(3),
ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 1;

-- CreateTable
CREATE TABLE "revalidation_outbox" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "tags" TEXT[],
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "claim_token" UUID,
    "claimed_until" TIMESTAMPTZ(3),
    "last_error" TEXT,
    "dead_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "revalidation_outbox_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "revalidation_outbox_due_idx" ON "revalidation_outbox"("next_attempt_at") WHERE (dead_at IS NULL);


-- Products already public before this migration count as published (slug changes redirect).
UPDATE "products" SET "published_at" = "created_at" WHERE "status" <> 'draft';

ALTER TABLE "products" ADD CONSTRAINT "products_version_check" CHECK ("version" >= 1);
ALTER TABLE "categories" ADD CONSTRAINT "categories_version_check" CHECK ("version" >= 1);
ALTER TABLE "brands" ADD CONSTRAINT "brands_version_check" CHECK ("version" >= 1);
ALTER TABLE "attributes" ADD CONSTRAINT "attributes_version_check" CHECK ("version" >= 1);
ALTER TABLE "revalidation_outbox" ADD CONSTRAINT "revalidation_outbox_tags_check"
  CHECK ("tags" IS NOT NULL AND cardinality("tags") >= 1 AND array_position("tags", NULL) IS NULL);
ALTER TABLE "revalidation_outbox" ADD CONSTRAINT "revalidation_outbox_attempts_check"
  CHECK ("attempts" >= 0);
