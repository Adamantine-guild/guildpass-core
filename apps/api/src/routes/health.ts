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

  // At most one readiness probe may be in flight per app instance.
  // Concurrent /ready requests share the same probe promise, so repeated
  // probes against a hanging database cannot accumulate uncontrolled
  // concurrent SELECT 1 operations.
  let pendingProbe: Promise<boolean> | null = null;
  const probe = (): Promise<boolean> => {
    pendingProbe ??= checkDatabaseReadiness(options.database, timeoutMs).finally(
      () => {
        pendingProbe = null;
      }
    );
    return pendingProbe;
  };

  app.get("/health", async () => {
    return {
      status: "ok",
      service: "guildpass-core-api"
    };
  });

  app.get("/ready", async (request: FastifyRequest, reply) => {
    const ready = await probe();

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
