import type { FastifyPluginAsync } from "fastify";
import { AppError } from "../errors/app-error.js";
import { RateLimiter } from "@guildpass/rate-limit";
import type { AuthenticationService } from "../modules/auth/authentication.service.js";
import type { SessionService } from "../modules/auth/session.service.js";
import { requireAuth } from "../plugins/authentication.js";

export interface AuthRoutesOptions {
  authentication: AuthenticationService;
  sessions: SessionService;
  /**
   * Process-local sliding-window limiters. These protect a single API
   * instance only — they are NOT distributed rate limiting. Replace
   * with a shared store when running multiple instances.
   */
  challengeLimiter?: RateLimiter;
  verifyLimiter?: RateLimiter;
}

const DEFAULT_CHALLENGE_LIMIT = { limit: 10, windowMs: 60_000 };
const DEFAULT_VERIFY_LIMIT = { limit: 20, windowMs: 60_000 };

async function enforceLimit(limiter: RateLimiter, key: string): Promise<void> {
  const decision = await limiter.check(key);
  if (!decision.allowed) {
    throw new AppError("RATE_LIMITED", "Too many authentication attempts. Try again later.");
  }
}

/**
 * SEP-10 wallet authentication endpoints.
 *
 * - `GET /auth` — issue a challenge transaction for `?account=`.
 * - `POST /auth` — submit the countersigned challenge `{transaction}` and
 *   receive a session JWT.
 * - `GET /auth/me` — protected; returns the resolved principal. Useful
 *   for clients to validate a token; not a business endpoint.
 *
 * `/health` and `/ready` remain unauthenticated.
 */
export const authRoutes: FastifyPluginAsync<AuthRoutesOptions> = async (
  app,
  options
) => {
  const challengeLimiter =
    options.challengeLimiter ??
    new RateLimiter(DEFAULT_CHALLENGE_LIMIT);
  const verifyLimiter =
    options.verifyLimiter ??
    new RateLimiter(DEFAULT_VERIFY_LIMIT);

  app.get("/auth", async (request) => {
    await enforceLimit(challengeLimiter, `auth:challenge:${request.ip}`);

    const query = request.query as Record<string, unknown>;
    const issued = await options.authentication.issueChallenge({
      account: query.account,
      homeDomain: query.home_domain,
      clientDomain: query.client_domain,
      memo: query.memo
    });
    // SEP-10 response contract uses snake_case field names.
    return {
      transaction: issued.transaction,
      network_passphrase: issued.networkPassphrase
    };
  });

  app.post("/auth", async (request) => {
    await enforceLimit(verifyLimiter, `auth:verify:${request.ip}`);

    const body = request.body;
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      throw new AppError("VALIDATION_FAILED", "A signed transaction is required.");
    }
    const fields = body as Record<string, unknown>;
    // Strict contract: only `transaction` is accepted; unknown fields are
    // rejected rather than silently ignored.
    const unknown = Object.keys(fields).filter((key) => key !== "transaction");
    if (unknown.length > 0) {
      throw new AppError("VALIDATION_FAILED", "Unsupported request fields.");
    }
    if (fields.transaction === undefined) {
      throw new AppError("VALIDATION_FAILED", "A signed transaction is required.");
    }
    return options.authentication.authenticate(fields.transaction);
  });

  app.get(
    "/auth/me",
    { preHandler: requireAuth(options.sessions) },
    async (request) => {
      const principal = request.auth;
      if (!principal) {
        throw new AppError("AUTHENTICATION_REQUIRED", "A bearer access token is required.");
      }
      return {
        walletId: principal.walletId,
        account: principal.accountAddress,
        network: principal.network,
        sessionId: principal.sessionId
      };
    }
  );
};
