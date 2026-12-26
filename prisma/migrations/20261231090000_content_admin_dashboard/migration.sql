-- AlterTable
ALTER TABLE "banners" ADD COLUMN     "deleted_at" TIMESTAMPTZ(3),
ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "blog_categories" ADD COLUMN     "deleted_at" TIMESTAMPTZ(3),
ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "blog_posts" ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "faqs" ADD COLUMN     "deleted_at" TIMESTAMPTZ(3),
ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "flash_sales" ADD COLUMN     "deleted_at" TIMESTAMPTZ(3),
ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "pages" ADD COLUMN     "deleted_at" TIMESTAMPTZ(3),
ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 1;

-- CreateTable
CREATE TABLE "job_cursors" (
    "name" TEXT NOT NULL,
    "position" TIMESTAMPTZ(3) NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "job_cursors_pkey" PRIMARY KEY ("name")
);

-- CreateIndex
CREATE INDEX "orders_delivered_at_idx" ON "orders"("delivered_at") WHERE (delivered_at IS NOT NULL);

-- CreateIndex
CREATE INDEX "refunds_processed_at_idx" ON "refunds"("processed_at") WHERE (status = 'processed'::refund_status);


-- Versions (optimistic locking): bumped by the shared trigger on every update.
ALTER TABLE "banners" ADD CONSTRAINT "banners_version_positive" CHECK (version >= 1);
ALTER TABLE "flash_sales" ADD CONSTRAINT "flash_sales_version_positive" CHECK (version >= 1);
ALTER TABLE "blog_posts" ADD CONSTRAINT "blog_posts_version_positive" CHECK (version >= 1);
ALTER TABLE "blog_categories" ADD CONSTRAINT "blog_categories_version_positive" CHECK (version >= 1);
ALTER TABLE "pages" ADD CONSTRAINT "pages_version_positive" CHECK (version >= 1);
ALTER TABLE "faqs" ADD CONSTRAINT "faqs_version_positive" CHECK (version >= 1);

CREATE TRIGGER banners_bump_version BEFORE UPDATE ON "banners"
  FOR EACH ROW EXECUTE FUNCTION bump_row_version();
CREATE TRIGGER flash_sales_bump_version BEFORE UPDATE ON "flash_sales"
  FOR EACH ROW EXECUTE FUNCTION bump_row_version();
CREATE TRIGGER blog_posts_bump_version BEFORE UPDATE ON "blog_posts"
  FOR EACH ROW EXECUTE FUNCTION bump_row_version();
CREATE TRIGGER blog_categories_bump_version BEFORE UPDATE ON "blog_categories"
  FOR EACH ROW EXECUTE FUNCTION bump_row_version();
CREATE TRIGGER pages_bump_version BEFORE UPDATE ON "pages"
  FOR EACH ROW EXECUTE FUNCTION bump_row_version();
CREATE TRIGGER faqs_bump_version BEFORE UPDATE ON "faqs"
  FOR EACH ROW EXECUTE FUNCTION bump_row_version();

-- Schedules: a window must end after it starts.
ALTER TABLE "banners" ADD CONSTRAINT "banners_window_order"
  CHECK (starts_at IS NULL OR ends_at IS NULL OR starts_at < ends_at);
ALTER TABLE "flash_sales" ADD CONSTRAINT "flash_sales_window_order" CHECK (starts_at < ends_at);

-- The storefront shows ONE running flash sale; two live sales may never share a moment. Holds
-- for concurrent writers too (the service maps the violation to 409 FLASH_SALE_OVERLAP).
ALTER TABLE "flash_sales" ADD CONSTRAINT "flash_sales_no_overlap"
  EXCLUDE USING gist (tstzrange(starts_at, ends_at, '[)') WITH &&)
  WHERE (is_active AND deleted_at IS NULL);
