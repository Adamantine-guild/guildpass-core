import type { FastifyReply, FastifyRequest } from "fastify";
import { AppError } from "../errors/app-error.js";
import type { SessionService } from "../modules/auth/session.service.js";

/**
 * Extracts and verifies the bearer access token, attaching the resolved
 * AuthenticatedPrincipal to `request.auth`.
 *
 * Usage: register as a route-level `preHandler` (or inside an
 * encapsulated plugin's onRequest hook) — authentication is always
 * explicit; nothing is authenticated by default.
 */
export function extractBearerToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (typeof header !== "string") {
    return null;
  }
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

export function requireAuth(sessions: SessionService) {
  return async (request: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    const token = extractBearerToken(request);
    if (!token) {
      throw new AppError(
        "AUTHENTICATION_REQUIRED",
        "A bearer access token is required."
      );
    }
    request.auth = await sessions.verifyAccessToken(token);
  };
}
