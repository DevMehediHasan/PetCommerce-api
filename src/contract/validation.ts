// Copied from the frontend repo (src/lib/validation/common.ts, src/lib/utils/phone.ts): the same
// rules and messages, so a field error reads the same whichever side caught it.
// Keep in sync by hand when the frontend changes.
import { z } from 'zod';

/**
 * Bangladesh mobile numbers: 01XXXXXXXXX (11 digits, operator digit 3–9).
 * Accepts +880 / 880 / 0088 prefixes, spaces and dashes; normalizes to the 11-digit local form.
 */
export const BD_PHONE_REGEX = /^01[3-9]\d{8}$/;

export function normalizeBdPhone(input: string): string {
  let digits = input.replace(/[\s\-().]/g, '');
  if (digits.startsWith('+')) digits = digits.slice(1);
  if (digits.startsWith('00880')) digits = digits.slice(5);
  else if (digits.startsWith('880')) digits = digits.slice(3);
  if (digits.length === 10 && digits.startsWith('1')) digits = `0${digits}`;
  return digits;
}

export const bdPhoneSchema = z
  .string()
  .trim()
  .min(1, { error: 'Phone number is required' })
  .max(32, { error: 'Enter a valid Bangladeshi mobile number (01XXXXXXXXX)' })
  .transform(normalizeBdPhone)
  .pipe(
    z.string().regex(BD_PHONE_REGEX, {
      error: 'Enter a valid Bangladeshi mobile number (01XXXXXXXXX)',
    }),
  );

export const personNameSchema = z
  .string()
  .trim()
  .min(2, { error: 'Name must be at least 2 characters' })
  .max(80, { error: 'Name must be at most 80 characters' });

export const emailSchema = z
  .email({ error: 'Enter a valid email address' })
  .trim()
  .toLowerCase()
  .max(254);

/** Optional email field: empty input becomes undefined. */
export const optionalEmailSchema = z
  .union([z.literal(''), emailSchema])
  .optional()
  .transform((value) => (value ? value : undefined));

export const passwordSchema = z
  .string()
  .min(8, { error: 'Password must be at least 8 characters' })
  .max(128, { error: 'Password must be at most 128 characters' });

export const otpCodeSchema = z
  .string()
  .trim()
  .regex(/^\d{6}$/, { error: 'Enter the 6-digit code' });

/** Optional trimmed text; empty input becomes undefined. */
export function optionalText(max: number) {
  return z
    .string()
    .trim()
    .max(max, { error: `Must be at most ${max} characters` })
    .optional()
    .transform((value) => (value ? value : undefined));
}

/** Opaque proof from POST /otp/verify. */
export const verificationTokenSchema = z.string().min(1).max(200);

/** Captcha token (checked by CaptchaService, which also reports a missing one). */
export const captchaTokenSchema = z.string().max(4096).optional();

/** Frontend src/lib/validation/common.ts idSchema. */
export const idSchema = z.uuid({ error: 'Invalid selection' });

/* ─── Addresses (frontend src/lib/validation/address.ts) ─── */

export const addressFieldsSchema = z.object({
  fullName: personNameSchema,
  phone: bdPhoneSchema,
  divisionId: idSchema,
  districtId: idSchema,
  areaId: idSchema,
  addressLine: z
    .string()
    .trim()
    .min(5, { error: 'Please enter your full address (house, road, area)' })
    .max(200, { error: 'Address must be at most 200 characters' }),
  landmark: optionalText(100),
});

export const savedAddressSchema = addressFieldsSchema.extend({
  label: z.enum(['home', 'office', 'other']),
  isDefault: z.boolean(),
});

/* ─── Reviews (frontend src/lib/validation/review.ts) ─── */

export const reviewFormSchema = z.object({
  rating: z.int().min(1, { error: 'Please select a rating' }).max(5),
  title: optionalText(100),
  body: z
    .string()
    .trim()
    .min(10, { error: 'Review must be at least 10 characters' })
    .max(2000, { error: 'Review must be at most 2000 characters' }),
});
