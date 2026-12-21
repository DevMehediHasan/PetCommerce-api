/** OTP rules (frontend mock: src/lib/api/mock/server/otp.ts). Tune here. */
export const OTP = {
  ttlSeconds: 5 * 60,
  maxAttempts: 5,
  resendSeconds: 60,
  /** Codes per phone + purpose per hour (mock: OTP_MAX_SENDS_PER_HOUR). */
  maxSendsPerHour: 5,
  /** Verification token (proof of the phone) lifetime. */
  verificationTtlSeconds: 10 * 60,
} as const;

/**
 * Per-IP caps catch only large abuse: mobile carriers in Bangladesh put thousands of customers
 * behind one CGNAT address. The real protection is per phone / per email plus captcha.
 */
export const PER_IP_LIMITS = {
  otpRequest: { name: 'otp-request', limit: 100, windowSeconds: 3600, failClosed: true },
  otpVerify: { name: 'otp-verify', limit: 300, windowSeconds: 3600, failClosed: true },
  passwordLogin: { name: 'login-password', limit: 100, windowSeconds: 3600, failClosed: true },
} as const;

export const OTP_PURPOSES = ['checkout', 'login', 'register', 'phone_change'] as const;
