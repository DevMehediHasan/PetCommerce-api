import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  Logger,
} from '@nestjs/common';
import type { Response } from 'express';

import { type ApiErrorBody, AppException } from './app-exception.js';
import { codeForStatus, ErrorCode } from './error-codes.js';

const GENERIC_MESSAGES: Record<number, string> = {
  400: 'The request could not be processed.',
  401: 'Please log in to continue.',
  403: 'You do not have permission to do this.',
  404: 'Not found.',
  405: 'Method not allowed.',
  409: 'The request conflicts with the current state.',
  413: 'The request is too large.',
  415: 'Unsupported content type.',
  422: 'Some details are missing or invalid.',
  429: 'Too many requests. Please try again later.',
  503: 'The service is temporarily unavailable. Please try again shortly.',
};

const INTERNAL_MESSAGE = 'Something went wrong. Please try again.';

export interface ErrorResult {
  status: number;
  body: ApiErrorBody;
}

/**
 * Maps ANY thrown value to `{ status, body }` with the frontend's error shape. Only
 * `AppException` messages reach the client verbatim; framework/unknown errors get a generic
 * message so internals never leak. `exposeDebug` (non-production) adds the original message.
 */
export function toErrorResult(error: unknown, exposeDebug: boolean): ErrorResult {
  if (error instanceof AppException) return { status: error.status, body: error.toBody() };

  if (error instanceof HttpException) {
    const status = error.getStatus();
    return {
      status,
      body: {
        code: codeForStatus(status),
        message:
          GENERIC_MESSAGES[status] ?? (status >= 500 ? INTERNAL_MESSAGE : GENERIC_MESSAGES[400]!),
        ...(exposeDebug && status < 500 ? { details: { debug: error.message } } : {}),
      },
    };
  }

  // Errors raised by Express middleware (body-parser: invalid JSON, body too large …).
  const status = httpStatusOf(error);
  if (status && status >= 400 && status < 500) {
    return {
      status,
      body: {
        code: codeForStatus(status),
        message: GENERIC_MESSAGES[status] ?? GENERIC_MESSAGES[400]!,
      },
    };
  }

  return {
    status: 500,
    body: {
      code: ErrorCode.INTERNAL_ERROR,
      message: INTERNAL_MESSAGE,
      ...(exposeDebug && error instanceof Error ? { details: { debug: error.message } } : {}),
    },
  };
}

function httpStatusOf(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const { status, statusCode } = error as { status?: unknown; statusCode?: unknown };
  const value = typeof status === 'number' ? status : statusCode;
  return typeof value === 'number' ? value : undefined;
}

/** Global filter: every error leaves the API as `{ code, message, details? }`. */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('Exceptions');

  constructor(private readonly exposeDebug: boolean) {}

  catch(error: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    const result = toErrorResult(error, this.exposeDebug);
    if (result.status >= 500) this.logger.error(error);
    if (response.headersSent) return;
    // Errors are never cached, even on routes marked @PublicCache().
    response.setHeader('Cache-Control', 'no-store');
    response.status(result.status).json(result.body);
  }
}
