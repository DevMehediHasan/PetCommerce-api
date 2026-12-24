-- AlterTable
ALTER TABLE "payments" ADD COLUMN     "captured_amount" INTEGER,
ADD COLUMN     "captured_currency" CHAR(3),
ADD COLUMN     "gateway_ref" TEXT,
ADD COLUMN     "review_reason" TEXT;

