import { z } from 'zod';

/**
 * Zod building blocks for query strings. Express gives `string | string[] | undefined` per key
 * (an array when the key repeats: the first value wins); an empty value counts as absent.
 */

function single(value: unknown): unknown {
  const first = Array.isArray(value) ? (value[0] as unknown) : value;
  return typeof first === 'string' && first.trim() === '' ? undefined : first;
}

/** Whole number in [min, max] (digits only, no sign/decimals). */
export function queryInt(options: { min?: number; max?: number } = {}) {
  const { min = 0, max = Number.MAX_SAFE_INTEGER } = options;
  return z.preprocess(
    single,
    z
      .string({ error: 'Must be a whole number' })
      .regex(/^\d{1,16}$/, { error: 'Must be a whole number' })
      .transform(Number)
      .pipe(
        z
          .number()
          .min(min, { error: `Must be at least ${min}` })
          .max(max, { error: `Must be at most ${max}` }),
      )
      .optional(),
  );
}

/** Trimmed text, at most `max` characters. */
export function queryText(max: number) {
  return z.preprocess(
    single,
    z
      .string({ error: 'Must be text' })
      .trim()
      .max(max, { error: `Must be at most ${max} characters` })
      .optional(),
  );
}

/** "1" / "true" → true, "0" / "false" → false. */
export function queryFlag() {
  return z.preprocess(
    single,
    z
      .enum(['1', 'true', '0', 'false'], { error: 'Must be 1 or 0' })
      .transform((value) => value === '1' || value === 'true')
      .optional(),
  );
}

export function queryEnum<const T extends readonly [string, ...string[]]>(values: T) {
  return z.preprocess(single, z.enum(values, { error: 'Invalid value' }).optional());
}

/** Comma-separated list ("a,b,c"): trimmed, blanks dropped, at most `maxItems` entries. */
export function queryList(maxItems: number, item: z.ZodType<string> = z.string().max(200)) {
  return z.preprocess(
    (value) => {
      const raw = single(value);
      if (typeof raw !== 'string') return raw;
      const items = raw
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean);
      return items.length ? items : undefined;
    },
    z
      .array(item, { error: 'Must be a comma-separated list' })
      .max(maxItems, { error: `At most ${maxItems} values` })
      .optional(),
  );
}

/** Any 8-4-4-4-12 hex id (uuidv7 rows and the seeded mockId() ids alike). */
export const uuidItem = z.guid({ error: 'Invalid id' });

export const isUuid = (value: string) => uuidItem.safeParse(value).success;
