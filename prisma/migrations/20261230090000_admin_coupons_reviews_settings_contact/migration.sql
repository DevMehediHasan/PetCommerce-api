-- AlterTable
ALTER TABLE "contact_messages" ADD COLUMN     "handled_by" UUID,
ADD COLUMN     "internal_note" TEXT,
ADD COLUMN     "resolved_at" TIMESTAMPTZ(3),
ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "coupons" ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "reviews" ADD COLUMN     "moderation_note" TEXT,
ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "settings" ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 1;

-- AddForeignKey
ALTER TABLE "contact_messages" ADD CONSTRAINT "contact_messages_handled_by_fkey" FOREIGN KEY ("handled_by") REFERENCES "admin_users"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- B5b-2: staff edit coupons, reviews, settings and contact messages with a version check.
-- Resolved messages carry their time (older rows: their last update).
UPDATE "contact_messages" SET resolved_at = updated_at WHERE status = 'resolved' AND resolved_at IS NULL;

ALTER TABLE "coupons"
  ADD CONSTRAINT "coupons_version_positive" CHECK (version >= 1),
  -- A percentage coupon always has a cap in poisha; the other types never have one.
  ADD CONSTRAINT "coupons_max_discount_by_type" CHECK (
    (type = 'percentage' AND max_discount IS NOT NULL AND max_discount > 0)
    OR (type <> 'percentage' AND max_discount IS NULL)
  ),
  ADD CONSTRAINT "coupons_per_customer_within_usage" CHECK (
    per_customer_limit IS NULL OR usage_limit IS NULL OR per_customer_limit <= usage_limit
  );
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_version_positive" CHECK (version >= 1);
ALTER TABLE "settings" ADD CONSTRAINT "settings_version_positive" CHECK (version >= 1);
ALTER TABLE "contact_messages"
  ADD CONSTRAINT "contact_messages_version_positive" CHECK (version >= 1),
  ADD CONSTRAINT "contact_messages_resolved_shape" CHECK ((status = 'resolved') = (resolved_at IS NOT NULL));

-- One shared trigger function: every UPDATE bumps the row's version.
CREATE FUNCTION bump_row_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.version := OLD.version + 1;
  RETURN NEW;
END;
$$;

CREATE TRIGGER coupons_bump_version BEFORE UPDATE ON "coupons"
  FOR EACH ROW EXECUTE FUNCTION bump_row_version();
CREATE TRIGGER reviews_bump_version BEFORE UPDATE ON "reviews"
  FOR EACH ROW EXECUTE FUNCTION bump_row_version();
CREATE TRIGGER settings_bump_version BEFORE UPDATE ON "settings"
  FOR EACH ROW EXECUTE FUNCTION bump_row_version();
CREATE TRIGGER contact_messages_bump_version BEFORE UPDATE ON "contact_messages"
  FOR EACH ROW EXECUTE FUNCTION bump_row_version();
