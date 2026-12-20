/**
 * Log redaction (pino `redact.paths`). Personal data and secrets never reach the logs:
 * phone, email, address, passwords, tokens, OTP codes, cookies. Keys are matched at the top level
 * of a logged object and up to two levels deep.
 */
const SENSITIVE_KEYS = [
  'phone',
  'email',
  'password',
  'currentPassword',
  'newPassword',
  'passwordHash',
  'token',
  'accessToken',
  'verificationToken',
  'phoneVerificationToken',
  'captchaToken',
  'code',
  'otp',
  'secret',
  'totpSecret',
  'address',
  'addressLine',
  'landmark',
  'shippingAddress',
  'fullName',
  'ip',
];

export const REDACT_PATHS = [
  'req.headers.cookie',
  'req.headers.authorization',
  'req.headers["x-csrf-token"]',
  'req.headers["x-revalidate-secret"]',
  'req.headers["x-internal-key"]',
  'req.headers["cf-connecting-ip"]',
  'req.headers["x-forwarded-for"]',
  'req.headers["x-real-ip"]',
  'req.remoteAddress',
  'res.headers["set-cookie"]',
  ...SENSITIVE_KEYS.flatMap((key) => [key, `*.${key}`, `*.*.${key}`]),
];
