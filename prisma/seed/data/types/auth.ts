// Copied from the frontend repo (src/types/auth.ts) so the seed reproduces the mock shop exactly.
// Keep in sync by hand when the frontend mocks change. Seed data only — never imported by src/.

/*
 * Auth requests. The session itself is an httpOnly cookie set by the backend: these calls
 * return the `Session` (user + expiry) but never a token, and nothing token-like is stored
 * by the frontend.
 */

/** POST /auth/login/otp — phone proven by POST /otp/verify (purpose "login"). */
export interface OtpLoginRequest {
  phone: string;
  phoneVerificationToken: string;
}

/** POST /auth/login/password */
export interface PasswordLoginRequest {
  email: string;
  password: string;
  captchaToken?: string;
}

/** POST /auth/register — phone proven by POST /otp/verify (purpose "register"). */
export interface RegisterRequest {
  name: string;
  phone: string;
  phoneVerificationToken: string;
  email?: string;
  password?: string;
}

/** PATCH /me */
export interface UpdateProfileRequest {
  name: string;
  email: string | null;
}

/** PUT /me/phone — new phone proven by POST /otp/verify (purpose "phone_change"). */
export interface ChangePhoneRequest {
  phone: string;
  phoneVerificationToken: string;
}

/** PUT /me/password. `currentPassword` is required when a password is already set. */
export interface SetPasswordRequest {
  currentPassword?: string;
  newPassword: string;
}
