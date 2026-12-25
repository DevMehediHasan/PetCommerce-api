-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "own_delivery" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "return_reason" TEXT,
ADD COLUMN     "returned_at" TIMESTAMPTZ(3),
ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 1;

-- CreateTable
CREATE TABLE "order_return_items" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "order_id" UUID NOT NULL,
    "order_item_id" UUID NOT NULL,
    "quantity" INTEGER NOT NULL,
    "disposition" TEXT NOT NULL,
    "admin_user_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "order_return_items_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "order_return_items_order_item_id_key" ON "order_return_items"("order_item_id");

-- CreateIndex
CREATE INDEX "order_return_items_order_id_idx" ON "order_return_items"("order_id");

-- AddForeignKey
ALTER TABLE "order_return_items" ADD CONSTRAINT "order_return_items_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_return_items" ADD CONSTRAINT "order_return_items_order_item_id_fkey" FOREIGN KEY ("order_item_id") REFERENCES "order_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_return_items" ADD CONSTRAINT "order_return_items_admin_user_id_fkey" FOREIGN KEY ("admin_user_id") REFERENCES "admin_users"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- B5b-1a: whole-order returns and staff edits. Orders already returned (demo data) were
-- customer returns.
UPDATE "orders" SET return_reason = 'customer_return', returned_at = updated_at
WHERE status = 'returned';

-- B5b-1a: whole-order returns and staff edits.
ALTER TABLE "orders"
  ADD CONSTRAINT "orders_version_positive" CHECK (version >= 1),
  ADD CONSTRAINT "orders_return_reason_values"
    CHECK (return_reason IS NULL OR return_reason IN ('delivery_failed', 'customer_return')),
  ADD CONSTRAINT "orders_returned_has_reason"
    CHECK ((status = 'returned') = (return_reason IS NOT NULL AND returned_at IS NOT NULL));

ALTER TABLE "order_return_items"
  ADD CONSTRAINT "order_return_items_quantity_positive" CHECK (quantity > 0),
  ADD CONSTRAINT "order_return_items_disposition_values"
    CHECK (disposition IN ('restock', 'damaged'));

-- Every UPDATE of an order row bumps its version (admin edits, customer cancel, expiry,
-- payment settle, revive): a staff form loaded before any of them is refused (409).
CREATE FUNCTION orders_bump_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.version := OLD.version + 1;
  RETURN NEW;
END;
$$;

CREATE TRIGGER orders_bump_version
  BEFORE UPDATE ON "orders"
  FOR EACH ROW EXECUTE FUNCTION orders_bump_version();
