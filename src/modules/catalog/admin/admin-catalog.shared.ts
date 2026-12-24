import { z } from 'zod';

import { AppException } from '../../../core/errors/app-exception.js';
import { ErrorCode } from '../../../core/errors/error-codes.js';
import { validationException } from '../../../core/errors/validation.js';
import { uuidItem } from '../../../core/http/query-params.js';
import { Prisma } from '../../../generated/prisma/client.js';

export type Tx = Prisma.TransactionClient;

/** Optimistic lock token: the version the admin's form was loaded with. */
export const versionSchema = z.int({ error: 'Version is required' }).min(1);

export const versionQuery = z.object({
  version: z.coerce.number({ error: 'Version is required' }).int().min(1),
});

/** An uploaded image (POST /admin/media) and its alt text. */
export const imageInputSchema = z.object({
  mediaId: uuidItem,
  alt: z.string().trim().max(200, 'Alt text must be at most 200 characters'),
});

export const optionalText = (max: number) =>
  z.string().trim().max(max, `Must be at most ${max} characters`).nullable().optional();

export const versionConflict = (currentVersion: number) =>
  new AppException(
    409,
    ErrorCode.VERSION_CONFLICT,
    'Someone else changed this in the meantime. Reload it and apply your change again.',
    { currentVersion },
  );

export const notFound = (what: string) =>
  new AppException(404, ErrorCode.NOT_FOUND, `${what} not found`);

/** 422 with one field error (same shape as schema validation). */
export function fieldError(field: string, message: string): AppException {
  return validationException([{ message, path: field.split('.') }]);
}

export const isUniqueViolation = (error: unknown): boolean =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';

/** Only the keys that were sent (PATCH semantics: undefined = unchanged). */
export function defined<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(value).filter(([, inner]) => inner !== undefined),
  ) as Partial<T>;
}
