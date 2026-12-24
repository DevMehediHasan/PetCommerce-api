-- B5a-3: admin stock adjustment reasons.
-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "inventory_reason" ADD VALUE 'restock';
ALTER TYPE "inventory_reason" ADD VALUE 'damaged';
ALTER TYPE "inventory_reason" ADD VALUE 'lost';
ALTER TYPE "inventory_reason" ADD VALUE 'correction';

