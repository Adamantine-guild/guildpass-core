import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import type { DatabaseClient } from "../infrastructure/database/client.js";
import {
  checkDatabaseReadiness,
  READINESS_TIMEOUT_MS
} from "../infrastructure/database/readiness.js";
import { correlationIdOf } from "../errors/error-handler.js";

export interface HealthRoutesOptions {
  database: DatabaseClient;
  readinessTimeoutMs?: number;
}

/**
 * Operational endpoints.
 *
 * - `GET /health` — liveness. Always 200 while the process is serving;
 *   deliberately performs no infrastructure checks so it stays up during
 *   dependency outages.
 * - `GET /ready` — readiness. 200 only when required infrastructure
 *   (currently PostgreSQL) is reachable within a bounded time; 503
 *   otherwise. Redis is intentionally not checked: it is not yet an
 *   application dependency.
 */
export const healthRoutes: FastifyPluginAsync<HealthRoutesOptions> = async (
  app,
  options
) => {
  const timeoutMs = options.readinessTimeoutMs ?? READINESS_TIMEOUT_MS;

  app.get("/health", async () => {
    return {
      status: "ok",
      service: "guildpass-core-api"
    };
  });

  app.get("/ready", async (request: FastifyRequest, reply) => {
    const ready = await checkDatabaseReadiness(options.database, timeoutMs);

    if (!ready) {
      const correlationId = correlationIdOf(request);
      return reply.status(503).send({
        error: {
          code: "SERVICE_UNAVAILABLE",
          message: "Required infrastructure is unavailable.",
          ...(correlationId ? { correlationId } : {})
        }
      });
    }

    return { status: "ready" };
  });
};
