-- Data migration: the COD hoarding guard setting (orders.maxPendingCodOrders, default 3).
-- seed:base only inserts missing settings rows, so an existing "orders" row needs the new key
-- here. Never overwrites a value an admin has set; a database without the row is left for
-- seed:base (which writes the full default row).
UPDATE "settings"
SET "value" = "value" || '{"maxPendingCodOrders": 3}'::jsonb,
    "updated_at" = now()
WHERE "key" = 'orders' AND NOT ("value" ? 'maxPendingCodOrders');
