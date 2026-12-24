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
  'idempotencyKey',
  'claimId',
  'code',
  'otp',
  'secret',
  'totpSecret',
  'recoveryCode',
  'recoveryCodes',
  'temporaryPassword',
  'otpauthUri',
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
  'req.headers["idempotency-key"]',
  'req.headers["x-revalidate-secret"]',
  'req.headers["x-internal-key"]',
  'req.headers["cf-connecting-ip"]',
  'req.headers["x-forwarded-for"]',
  'req.headers["x-real-ip"]',
  'req.remoteAddress',
  'res.headers["set-cookie"]',
  ...SENSITIVE_KEYS.flatMap((key) => [key, `*.${key}`, `*.*.${key}`]),
];

/**
 * HTTP log serializers: a request line carries only id, method and url (never headers or the
 * body, so tokens sent in a body or header cannot reach the logs), a response only its status.
 * No endpoint takes a secret in its URL (access tokens are POSTed for that reason).
 */
export const HTTP_SERIALIZERS = {
  req: (req: { id: string; method: string; url: string }) => ({
    id: req.id,
    method: req.method,
    url: req.url,
  }),
  res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
};
