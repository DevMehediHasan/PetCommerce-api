import type { StandardSchemaV1 } from '@standard-schema/spec';

import { AppException } from './app-exception.js';
import { ErrorCode } from './error-codes.js';

type Issue = StandardSchemaV1.Issue;

function pathOf(issue: Issue): string {
  return (issue.path ?? [])
    .map((segment) => String(typeof segment === 'object' ? segment.key : segment))
    .join('.');
}

/**
 * Field errors keyed by dotted path ("shippingAddress.phone"); "_root" for whole-value errors.
 * Same shape as the frontend mock backend: `details.fieldErrors[field] = string[]`.
 */
export function fieldErrorsOf(issues: readonly Issue[]): Record<string, string[]> {
  const fieldErrors: Record<string, string[]> = {};
  for (const issue of issues) {
    const key = pathOf(issue) || '_root';
    (fieldErrors[key] ??= []).push(issue.message);
  }
  return fieldErrors;
}

/** 422 VALIDATION_FAILED, as the frontend expects (exceptionFactory of the schema pipe). */
export function validationException(issues: readonly Issue[]): AppException {
  return new AppException(
    422,
    ErrorCode.VALIDATION_FAILED,
    'Some details are missing or invalid.',
    {
      fieldErrors: fieldErrorsOf(issues),
    },
  );
}
