-- B5a-1: admin authentication hardening — TOTP enrollment/replay columns, forced password
-- change, 2FA-stage + re-auth on sessions, single-use recovery codes, raw IP + actor type on
-- the (append-only) audit log.

-- AlterTable
ALTER TABLE "admin_sessions" ADD COLUMN     "ip" INET,
ADD COLUMN     "mfa_verified_at" TIMESTAMPTZ(3),
ADD COLUMN     "reauth_at" TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "admin_users" ADD COLUMN     "must_change_password" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "password_changed_at" TIMESTAMPTZ(3),
ADD COLUMN     "totp_last_used_step" BIGINT,
ADD COLUMN     "totp_pending_secret_enc" BYTEA;

-- AlterTable
ALTER TABLE "audit_logs" ADD COLUMN     "actor_type" "actor_type" NOT NULL DEFAULT 'admin',
ADD COLUMN     "ip" INET;

-- CreateTable
CREATE TABLE "admin_recovery_codes" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "admin_user_id" UUID NOT NULL,
    "code_hash" TEXT NOT NULL,
    "used_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "admin_recovery_codes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "admin_recovery_codes_code_hash_key" ON "admin_recovery_codes"("code_hash");

-- CreateIndex
CREATE INDEX "admin_recovery_codes_admin_user_id_idx" ON "admin_recovery_codes"("admin_user_id");

-- AddForeignKey
ALTER TABLE "admin_recovery_codes" ADD CONSTRAINT "admin_recovery_codes_admin_user_id_fkey" FOREIGN KEY ("admin_user_id") REFERENCES "admin_users"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- A TOTP time step is never negative.
ALTER TABLE "admin_users"
  ADD CONSTRAINT "admin_users_totp_last_used_step_non_negative"
  CHECK (totp_last_used_step IS NULL OR totp_last_used_step >= 0);
