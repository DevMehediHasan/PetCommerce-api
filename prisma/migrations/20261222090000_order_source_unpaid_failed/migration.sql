-- CreateEnum
CREATE TYPE "order_source" AS ENUM ('cart', 'buy_now');

-- DropIndex
DROP INDEX "orders_payment_due_idx";

-- DropIndex
DROP INDEX "orders_unpaid_online_phone_idx";

-- DropIndex
DROP INDEX "orders_unpaid_online_user_idx";

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "source" "order_source" NOT NULL DEFAULT 'buy_now';

-- CreateIndex
CREATE INDEX "orders_unpaid_online_phone_idx" ON "orders"("phone") WHERE (status = 'pending'::order_status) AND (payment_method <> 'cod'::payment_method) AND (payment_status = ANY (ARRAY['unpaid'::payment_status, 'pending'::payment_status, 'failed'::payment_status]));

-- CreateIndex
CREATE INDEX "orders_unpaid_online_user_idx" ON "orders"("user_id") WHERE (status = 'pending'::order_status) AND (payment_method <> 'cod'::payment_method) AND (payment_status = ANY (ARRAY['unpaid'::payment_status, 'pending'::payment_status, 'failed'::payment_status]));

-- CreateIndex
CREATE INDEX "orders_payment_due_idx" ON "orders"("payment_due_at") WHERE (status = 'pending'::order_status) AND (payment_method <> 'cod'::payment_method) AND (payment_status = ANY (ARRAY['unpaid'::payment_status, 'pending'::payment_status, 'failed'::payment_status]));

