import { NotFoundException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';

import { AppException } from './app-exception.js';
import { toErrorResult } from './exception.filter.js';
import { fieldErrorsOf } from './validation.js';

describe('toErrorResult', () => {
  it('passes AppException through verbatim', () => {
    const error = new AppException(409, 'PHONE_TAKEN', 'Taken.', { field: 'phone' });
    expect(toErrorResult(error, false)).toEqual({
      status: 409,
      body: { code: 'PHONE_TAKEN', message: 'Taken.', details: { field: 'phone' } },
    });
  });

  it('maps Nest HTTP exceptions to a code and a generic message', () => {
    const result = toErrorResult(new NotFoundException('Cannot GET /secret/path'), false);
    expect(result).toEqual({ status: 404, body: { code: 'NOT_FOUND', message: 'Not found.' } });
  });

  it('maps body-parser style errors (status property)', () => {
    const error = Object.assign(new Error('request entity too large'), { status: 413 });
    expect(toErrorResult(error, false).body.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('hides internal error messages in production', () => {
    const result = toErrorResult(new Error('relation "users" does not exist'), false);
    expect(result.status).toBe(500);
    expect(result.body).toEqual({
      code: 'INTERNAL_ERROR',
      message: 'Something went wrong. Please try again.',
    });
  });

  it('adds a debug message outside production', () => {
    const result = toErrorResult(new Error('boom'), true);
    expect(result.body.details).toEqual({ debug: 'boom' });
  });
});

describe('fieldErrorsOf', () => {
  it('groups messages by dotted path', () => {
    expect(
      fieldErrorsOf([
        { message: 'Invalid phone', path: ['shippingAddress', { key: 'phone' }] },
        { message: 'Too short', path: ['shippingAddress', 'phone'] },
        { message: 'Bad body' },
      ]),
    ).toEqual({
      'shippingAddress.phone': ['Invalid phone', 'Too short'],
      _root: ['Bad body'],
    });
  });
});
