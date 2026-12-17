/** Error body of every non-2xx response. Mirrors the frontend's `ApiErrorBody` 1:1. */
export interface ApiErrorBody {
  code: string;
  /** Safe to show to the customer. */
  message: string;
  details?: Record<string, unknown>;
}

/**
 * The one exception business code throws. `message` must be customer-safe; anything internal
 * goes to the log, never into the response.
 */
export class AppException extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AppException';
  }

  toBody(): ApiErrorBody {
    return {
      code: this.code,
      message: this.message,
      ...(this.details ? { details: this.details } : {}),
    };
  }
}
