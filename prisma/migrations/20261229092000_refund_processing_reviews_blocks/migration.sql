-- AlterTable
ALTER TABLE "payments" ADD COLUMN     "review_note" TEXT,
ADD COLUMN     "review_resolution" TEXT,
ADD COLUMN     "review_resolved_at" TIMESTAMPTZ(3),
ADD COLUMN     "review_resolved_by" UUID;

-- AlterTable
ALTER TABLE "refunds" ADD COLUMN     "attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "gateway_attempted_at" TIMESTAMPTZ(3),
ADD COLUMN     "gateway_ref" TEXT,
ADD COLUMN     "last_error" TEXT,
ADD COLUMN     "mode" TEXT,
ADD COLUMN     "note" TEXT,
ADD COLUMN     "processing_started_at" TIMESTAMPTZ(3),
ADD COLUMN     "resolution" TEXT,
ADD COLUMN     "review_reason" TEXT,
ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 1;

-- CreateTable
CREATE TABLE "blocked_phones" (
    "phone" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "blocked_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "blocked_phones_pkey" PRIMARY KEY ("phone")
);

-- CreateIndex
CREATE INDEX "refunds_processing_idx" ON "refunds"("processing_started_at") WHERE (status = 'processing'::refund_status);

-- CreateIndex
CREATE INDEX "refunds_status_created_at_idx" ON "refunds"("status", "created_at");

-- AddForeignKey
ALTER TABLE "blocked_phones" ADD CONSTRAINT "blocked_phones_blocked_by_fkey" FOREIGN KEY ("blocked_by") REFERENCES "admin_users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_review_resolved_by_fkey" FOREIGN KEY ("review_resolved_by") REFERENCES "admin_users"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- B5b-1b: refund processing, payment review resolution, COD phone blocks.
-- Processed refunds always carry a reference and a time (older rows get a placeholder).
UPDATE "refunds" SET reference = 'legacy-' || id::text WHERE status = 'processed' AND reference IS NULL;
UPDATE "refunds" SET processed_at = updated_at WHERE status = 'processed' AND processed_at IS NULL;

ALTER TABLE "refunds"
  ADD CONSTRAINT "refunds_mode_values" CHECK (mode IS NULL OR mode IN ('gateway', 'manual')),
  ADD CONSTRAINT "refunds_gateway_needs_payment"
    CHECK (mode IS DISTINCT FROM 'gateway' OR payment_id IS NOT NULL),
  ADD CONSTRAINT "refunds_processing_shape"
    CHECK (status <> 'processing' OR (mode = 'gateway' AND processing_started_at IS NOT NULL)),
  ADD CONSTRAINT "refunds_processed_shape"
    CHECK (status <> 'processed' OR (processed_at IS NOT NULL AND reference IS NOT NULL)),
  ADD CONSTRAINT "refunds_resolution_values"
    CHECK (resolution IS NULL OR resolution IN ('manual_processed', 'not_refunded')),
  ADD CONSTRAINT "refunds_review_reason_values"
    CHECK (review_reason IS NULL OR review_reason IN ('gateway_processed_after_not_refunded')),
  ADD CONSTRAINT "refunds_attempts_non_negative" CHECK (attempts >= 0),
  ADD CONSTRAINT "refunds_version_positive" CHECK (version >= 1);

ALTER TABLE "payments"
  ADD CONSTRAINT "payments_review_resolution_values"
    CHECK (review_resolution IS NULL OR review_resolution IN ('refund_captured', 'apply_to_order', 'dismissed')),
  ADD CONSTRAINT "payments_review_resolved_shape"
    CHECK (review_resolution IS NULL OR (review_reason IS NOT NULL AND review_resolved_at IS NOT NULL));

ALTER TABLE "blocked_phones"
  ADD CONSTRAINT "blocked_phones_phone_format" CHECK (phone ~ '^01[3-9][0-9]{8}$'),
  ADD CONSTRAINT "blocked_phones_reason_present" CHECK (length(btrim(reason)) > 0);

-- Every UPDATE of a refund bumps its version (staff forms loaded before any change get 409).
CREATE FUNCTION refunds_bump_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.version := OLD.version + 1;
  RETURN NEW;
END;
$$;

CREATE TRIGGER refunds_bump_version
  BEFORE UPDATE ON "refunds"
  FOR EACH ROW EXECUTE FUNCTION refunds_bump_version();
