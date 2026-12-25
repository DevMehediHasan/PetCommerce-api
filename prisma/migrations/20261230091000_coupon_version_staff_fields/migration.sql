-- Coupon version counts STAFF edits only: an order claiming or releasing a use (used_count)
-- must not invalidate the form a staff member has open.
CREATE FUNCTION coupons_bump_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.code, NEW.description, NEW.type, NEW.value, NEW.min_order_amount, NEW.max_discount,
      NEW.starts_at, NEW.ends_at, NEW.usage_limit, NEW.per_customer_limit, NEW.first_order_only,
      NEW.is_active, NEW.deleted_at)
     IS DISTINCT FROM
     (OLD.code, OLD.description, OLD.type, OLD.value, OLD.min_order_amount, OLD.max_discount,
      OLD.starts_at, OLD.ends_at, OLD.usage_limit, OLD.per_customer_limit, OLD.first_order_only,
      OLD.is_active, OLD.deleted_at) THEN
    NEW.version := OLD.version + 1;
  ELSE
    NEW.version := OLD.version;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER coupons_bump_version ON "coupons";
CREATE TRIGGER coupons_bump_version BEFORE UPDATE ON "coupons"
  FOR EACH ROW EXECUTE FUNCTION coupons_bump_version();
