// Copied from the frontend repo (src/types/otp.ts) so the seed reproduces the mock shop exactly.
// Keep in sync by hand when the frontend mocks change. Seed data only — never imported by src/.

/**
 * Phone OTP (SMS) verification. A verification token is only valid for the purpose (and phone)
 * it was issued for: cash-on-delivery checkout, login, registration or changing the phone.
 */
export type OtpPurpose = 'checkout' | 'login' | 'register' | 'phone_change';

/** POST /otp/request */
export interface OtpRequest {
  phone: string;
  purpose: OtpPurpose;
  captchaToken?: string;
}

export interface OtpRequestResult {
  /** Normalized phone the code was sent to. */
  phone: string;
  expiresAt: string;
  /** Seconds until "Resend code" is allowed. */
  resendAfterSeconds: number;
  /** Wrong-code attempts allowed for this code. */
  maxAttempts: number;
}

/** POST /otp/verify */
export interface OtpVerifyRequest {
  phone: string;
  purpose: OtpPurpose;
  code: string;
}

export interface OtpVerifyResult {
  /** Short-lived, single-use proof that `phone` was verified for this purpose. */
  verificationToken: string;
}
