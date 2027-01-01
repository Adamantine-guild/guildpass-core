/**
 * Framework-independent application error contract.
 *
 * `AppError` carries a stable machine-readable `code` and a public-safe
 * `message`. It has no dependency on Fastify (or any other transport) so it
 * can be thrown from domain services, repositories and infrastructure
 * adapters alike. The HTTP layer maps codes to status codes; see
 * `error-handler.ts`.
 *
 * Contract consumed by guildpass-sdk:
 *
 *   { "error": { "code": string, "message": string, "correlationId"?: string } }
 */

export const APP_ERROR_CODES = [
  "VALIDATION_FAILED",
  "RESOURCE_NOT_FOUND",
  "CONFLICT",
  "AUTHENTICATION_REQUIRED",
  "PERMISSION_DENIED",
  "RATE_LIMITED",
  "SERVICE_UNAVAILABLE",
  "INTERNAL_ERROR"
] as const;

export type AppErrorCode = (typeof APP_ERROR_CODES)[number];

const STATUS_BY_CODE: Record<AppErrorCode, number> = {
  VALIDATION_FAILED: 400,
  RESOURCE_NOT_FOUND: 404,
  CONFLICT: 409,
  AUTHENTICATION_REQUIRED: 401,
  PERMISSION_DENIED: 403,
  RATE_LIMITED: 429,
  SERVICE_UNAVAILABLE: 503,
  INTERNAL_ERROR: 500
};

/**
 * Application-level error. `message` must be safe to expose to API clients:
 * never include stack traces, SQL, connection strings or other internals.
 */
export class AppError extends Error {
  readonly code: AppErrorCode;

  constructor(
    code: AppErrorCode,
    message: string,
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = "AppError";
    this.code = code;
  }

  get statusCode(): number {
    return STATUS_BY_CODE[this.code];
  }
}

export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}
