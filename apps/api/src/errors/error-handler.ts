import type {
  FastifyError,
  FastifyInstance,
  FastifyReply,
  FastifyRequest
} from "fastify";
import { AppError, type AppErrorCode } from "./app-error.js";

/**
 * Central Fastify error handling.
 *
 * Registered directly on the root Fastify instance (not inside an
 * encapsulated plugin) so the handler applies to every route regardless of
 * plugin boundaries.
 *
 * Behaviour:
 * - `AppError` instances map to their declared status code and expose only
 *   their public-safe code/message.
 * - Client errors produced by Fastify itself (malformed JSON, schema
 *   validation failures, etc.) map to a 4xx response with a generic safe
 *   message; internals are never echoed.
 * - Anything else is treated as an internal failure: logged with full
 *   detail server-side, and the client receives a generic 500.
 * - Every error response carries the request correlation ID when available.
 */

const CLIENT_ERROR_MESSAGES: Record<number, string> = {
  400: "The request could not be processed.",
  401: "Authentication is required.",
  403: "You do not have permission to perform this action.",
  404: "The requested resource was not found.",
  409: "The request conflicts with the current state.",
  429: "Too many requests."
};

function codeForStatus(statusCode: number): AppErrorCode {
  switch (statusCode) {
    case 401:
      return "AUTHENTICATION_REQUIRED";
    case 403:
      return "PERMISSION_DENIED";
    case 429:
      return "RATE_LIMITED";
    case 404:
      return "RESOURCE_NOT_FOUND";
    case 409:
      return "CONFLICT";
    default:
      return "VALIDATION_FAILED";
  }
}

function sendError(
  reply: FastifyReply,
  statusCode: number,
  code: AppErrorCode,
  message: string,
  correlationId: string | undefined
) {
  return reply.status(statusCode).send({
    error: {
      code,
      message,
      ...(correlationId ? { correlationId } : {})
    }
  });
}

export function correlationIdOf(request: FastifyRequest): string | undefined {
  const id = request.correlationId;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

export function registerErrorHandling(app: FastifyInstance): void {
  app.setErrorHandler(
    (error: FastifyError | AppError | Error, request: FastifyRequest, reply: FastifyReply) => {
      const correlationId = correlationIdOf(request);

      if (error instanceof AppError) {
        void sendError(reply, error.statusCode, error.code, error.message, correlationId);
        return;
      }

      const statusCode =
        typeof (error as FastifyError).statusCode === "number" &&
        (error as FastifyError).statusCode! >= 400 &&
        (error as FastifyError).statusCode! < 500
          ? (error as FastifyError).statusCode!
          : 500;

      if (statusCode === 500) {
        request.log.error({ err: error }, "unhandled error");
        void sendError(
          reply,
          500,
          "INTERNAL_ERROR",
          "An unexpected error occurred.",
          correlationId
        );
        return;
      }

      const message =
        CLIENT_ERROR_MESSAGES[statusCode] ?? "The request could not be processed.";
      void sendError(reply, statusCode, codeForStatus(statusCode), message, correlationId);
    }
  );

  app.setNotFoundHandler((request: FastifyRequest, reply: FastifyReply) => {
    void sendError(
      reply,
      404,
      "RESOURCE_NOT_FOUND",
      "The requested resource was not found.",
      correlationIdOf(request)
    );
  });
}
