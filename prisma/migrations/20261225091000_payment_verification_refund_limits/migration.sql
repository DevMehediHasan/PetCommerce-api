-- AlterTable
ALTER TABLE "payments" ADD COLUMN     "gateway_final_at" TIMESTAMPTZ(3),
ADD COLUMN     "last_verified_at" TIMESTAMPTZ(3);

-- CreateIndex
CREATE INDEX "payments_non_final_idx" ON "payments"("created_at") WHERE (gateway_final_at IS NULL);

-- CreateIndex
CREATE INDEX "refunds_payment_id_idx" ON "refunds"("payment_id");

-- CreateIndex
CREATE UNIQUE INDEX "refunds_auto_payment_key" ON "refunds"("payment_id") WHERE (reason = ANY (ARRAY['duplicate_payment'::text, 'late_payment'::text, 'amount_mismatch'::text]));


-- Refund ceiling (Prisma cannot model triggers; refunds_amount_positive already exists). Refunds that are not failed never exceed:
--   * for an online payment: the amount the gateway actually captured (payments.captured_amount);
--   * for cash on delivery (payment_id NULL): the order total.
-- The payment (or order) row is locked first, so concurrent refunds are checked one at a time.
CREATE FUNCTION refunds_within_ceiling() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  ceiling integer;
  refunded integer;
BEGIN
  IF NEW.status = 'failed' THEN
    RETURN NEW;
  END IF;
  IF NEW.payment_id IS NOT NULL THEN
    SELECT captured_amount INTO ceiling FROM payments WHERE id = NEW.payment_id FOR UPDATE;
    SELECT coalesce(sum(amount), 0) INTO refunded FROM refunds
      WHERE payment_id = NEW.payment_id AND status <> 'failed' AND id <> NEW.id;
  ELSE
    SELECT total INTO ceiling FROM orders WHERE id = NEW.order_id FOR UPDATE;
    SELECT coalesce(sum(amount), 0) INTO refunded FROM refunds
      WHERE order_id = NEW.order_id AND payment_id IS NULL AND status <> 'failed' AND id <> NEW.id;
  END IF;
  IF ceiling IS NULL OR refunded + NEW.amount > ceiling THEN
    RAISE EXCEPTION 'refund exceeds the refundable amount (% + % > %)', refunded, NEW.amount, ceiling
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER refunds_within_ceiling
  BEFORE INSERT OR UPDATE OF amount, status, payment_id, order_id ON "refunds"
  FOR EACH ROW EXECUTE FUNCTION refunds_within_ceiling();
