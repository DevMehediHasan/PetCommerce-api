-- Integrity rules Prisma cannot express: CHECK constraints, sequence ownership, and the
-- append-only trigger on audit_logs. Prisma's schema diff ignores CHECK constraints and triggers,
-- so these never show up as drift.

-- order_number_seq belongs to orders.order_number: dropping the column drops the sequence, and
-- TRUNCATE ... RESTART IDENTITY (test resets) restarts it at 250201.
ALTER SEQUENCE "order_number_seq" OWNED BY "orders"."order_number";

-- ─── Customers ──────────────────────────────────────────────────────────────────────────
ALTER TABLE "users"
  ADD CONSTRAINT "users_phone_format" CHECK (phone ~ '^01[3-9][0-9]{8}$');

ALTER TABLE "addresses"
  ADD CONSTRAINT "addresses_phone_format" CHECK (phone ~ '^01[3-9][0-9]{8}$');

ALTER TABLE "pets"
  ADD CONSTRAINT "pets_weight_range" CHECK (weight_kg IS NULL OR (weight_kg > 0 AND weight_kg <= 200));

ALTER TABLE "media"
  ADD CONSTRAINT "media_one_owner" CHECK (num_nonnulls(owner_user_id, owner_admin_id) = 1),
  ADD CONSTRAINT "media_positive_size" CHECK (width > 0 AND height > 0 AND bytes > 0);

ALTER TABLE "cart_items"
  ADD CONSTRAINT "cart_items_quantity_positive" CHECK (quantity > 0);

-- ─── Catalog ────────────────────────────────────────────────────────────────────────────
ALTER TABLE "categories"
  ADD CONSTRAINT "categories_not_own_parent" CHECK (parent_id IS NULL OR parent_id <> id);

ALTER TABLE "products"
  ADD CONSTRAINT "products_listing_price_non_negative" CHECK (listing_price IS NULL OR listing_price >= 0),
  ADD CONSTRAINT "products_rating_average_range" CHECK (rating_average >= 0 AND rating_average <= 5),
  ADD CONSTRAINT "products_counters_non_negative" CHECK (rating_count >= 0 AND sold_count >= 0 AND variant_count >= 0);

ALTER TABLE "product_variants"
  ADD CONSTRAINT "product_variants_stock_non_negative" CHECK (stock >= 0),
  ADD CONSTRAINT "product_variants_price_non_negative" CHECK (price >= 0),
  ADD CONSTRAINT "product_variants_compare_at_above_price" CHECK (compare_at_price IS NULL OR compare_at_price > price),
  ADD CONSTRAINT "product_variants_low_stock_threshold_non_negative" CHECK (low_stock_threshold IS NULL OR low_stock_threshold >= 0);

ALTER TABLE "product_images"
  ADD CONSTRAINT "product_images_positive_size" CHECK (width > 0 AND height > 0);

ALTER TABLE "product_attribute_values"
  ADD CONSTRAINT "product_attribute_values_one_value" CHECK (num_nonnulls(option_id, value_text, value_number, value_bool) = 1);

ALTER TABLE "variant_attribute_values"
  ADD CONSTRAINT "variant_attribute_values_one_value" CHECK (num_nonnulls(option_id, value_text, value_number, value_bool) = 1);

-- ─── Inventory ──────────────────────────────────────────────────────────────────────────
ALTER TABLE "inventory_movements"
  ADD CONSTRAINT "inventory_movements_delta_non_zero" CHECK (delta <> 0),
  ADD CONSTRAINT "inventory_movements_stock_after_non_negative" CHECK (stock_after >= 0);

-- ─── Coupons ────────────────────────────────────────────────────────────────────────────
ALTER TABLE "coupons"
  ADD CONSTRAINT "coupons_value_by_type" CHECK (
    (type = 'percentage' AND value BETWEEN 1 AND 100)
    OR (type = 'fixed' AND value > 0)
    OR (type = 'free_shipping' AND value = 0)
  ),
  ADD CONSTRAINT "coupons_amounts_non_negative" CHECK (min_order_amount >= 0 AND (max_discount IS NULL OR max_discount >= 0)),
  ADD CONSTRAINT "coupons_usage_within_limit" CHECK (used_count >= 0 AND (usage_limit IS NULL OR (usage_limit > 0 AND used_count <= usage_limit))),
  ADD CONSTRAINT "coupons_per_customer_limit_positive" CHECK (per_customer_limit IS NULL OR per_customer_limit > 0),
  ADD CONSTRAINT "coupons_period_valid" CHECK (ends_at IS NULL OR ends_at > starts_at);

ALTER TABLE "coupon_redemptions"
  ADD CONSTRAINT "coupon_redemptions_discount_non_negative" CHECK (discount_amount >= 0),
  ADD CONSTRAINT "coupon_redemptions_phone_format" CHECK (phone ~ '^01[3-9][0-9]{8}$');

-- ─── Orders ─────────────────────────────────────────────────────────────────────────────
ALTER TABLE "orders"
  ADD CONSTRAINT "orders_phone_format" CHECK (phone ~ '^01[3-9][0-9]{8}$'),
  ADD CONSTRAINT "orders_amounts_non_negative" CHECK (
    subtotal >= 0 AND item_discount >= 0 AND shipping_fee >= 0 AND shipping_discount >= 0 AND total >= 0
  ),
  ADD CONSTRAINT "orders_item_discount_within_subtotal" CHECK (item_discount <= subtotal),
  ADD CONSTRAINT "orders_shipping_discount_within_fee" CHECK (shipping_discount <= shipping_fee),
  ADD CONSTRAINT "orders_total_matches" CHECK (total = subtotal - item_discount + shipping_fee - shipping_discount),
  ADD CONSTRAINT "orders_coupon_code_with_coupon" CHECK ((coupon_id IS NULL) = (coupon_code IS NULL));

ALTER TABLE "order_items"
  ADD CONSTRAINT "order_items_quantity_positive" CHECK (quantity > 0),
  ADD CONSTRAINT "order_items_unit_price_non_negative" CHECK (unit_price >= 0),
  ADD CONSTRAINT "order_items_line_total_matches" CHECK (line_total = unit_price * quantity);

-- ─── Payments ───────────────────────────────────────────────────────────────────────────
ALTER TABLE "payments"
  ADD CONSTRAINT "payments_amount_positive" CHECK (amount > 0),
  ADD CONSTRAINT "payments_online_method" CHECK (method <> 'cod');

ALTER TABLE "refunds"
  ADD CONSTRAINT "refunds_amount_positive" CHECK (amount > 0);

-- ─── Reviews ────────────────────────────────────────────────────────────────────────────
ALTER TABLE "reviews"
  ADD CONSTRAINT "reviews_rating_range" CHECK (rating BETWEEN 1 AND 5),
  ADD CONSTRAINT "reviews_order_item_needs_user" CHECK (order_item_id IS NULL OR user_id IS NOT NULL);

-- ─── Content ────────────────────────────────────────────────────────────────────────────
ALTER TABLE "banners"
  ADD CONSTRAINT "banners_period_valid" CHECK (starts_at IS NULL OR ends_at IS NULL OR ends_at > starts_at);

ALTER TABLE "flash_sales"
  ADD CONSTRAINT "flash_sales_period_valid" CHECK (ends_at > starts_at);

ALTER TABLE "blog_posts"
  ADD CONSTRAINT "blog_posts_reading_minutes_positive" CHECK (reading_minutes > 0);

-- ─── Admin ──────────────────────────────────────────────────────────────────────────────
ALTER TABLE "admin_users"
  ADD CONSTRAINT "admin_users_failed_login_count_non_negative" CHECK (failed_login_count >= 0);

-- ─── Audit log: append-only ─────────────────────────────────────────────────────────────
CREATE FUNCTION "audit_logs_reject_change"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is append-only (% rejected)', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER "audit_logs_append_only"
  BEFORE UPDATE OR DELETE ON "audit_logs"
  FOR EACH ROW EXECUTE FUNCTION "audit_logs_reject_change"();
