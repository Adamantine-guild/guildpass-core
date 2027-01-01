import Fastify from "fastify";
import { correlationPlugin } from "./plugins/correlation.js";
import { registerErrorHandling } from "./errors/error-handler.js";
import { healthRoutes } from "./routes/health.js";
import { authRoutes } from "./routes/auth.js";
import type { RateLimiter } from "@guildpass/rate-limit";
import { prisma } from "./infrastructure/database/client.js";
import { createServices } from "./container.js";
import type { AppServices } from "./container.js";
import type { DatabaseClient } from "./infrastructure/database/client.js";

export interface BuildAppOptions {
  /**
   * Database client used by readiness probes. Defaults to the shared
   * Prisma singleton; tests should inject a fake.
   */
  database?: DatabaseClient;
  /** Override the readiness probe timeout (mainly for tests). */
  readinessTimeoutMs?: number;
  /**
   * Composed application services. Defaults to services backed by the
   * shared Prisma client; tests may inject fakes via `createServices`
   * alternatives or construct services directly.
   */
  services?: AppServices;
  /**
   * Optional process-local rate limiters for the auth endpoints
   * (mainly for tests). Defaults are applied inside the route plugin.
   */
  authRateLimiters?: {
    challenge?: RateLimiter;
    verify?: RateLimiter;
  };
}

export function buildApp(options: BuildAppOptions = {}) {
  const app = Fastify({
    logger: true
  });

  const database = options.database ?? prisma;
  const services = options.services ?? createServices(prisma);

  registerErrorHandling(app);
  app.register(correlationPlugin);
  app.register(healthRoutes, {
    database,
    readinessTimeoutMs: options.readinessTimeoutMs
  });

  // Authentication endpoints exist only when auth services were composed
  // (i.e. a complete auth configuration was supplied).
  if (services.authentication && services.sessions) {
    app.register(authRoutes, {
      authentication: services.authentication,
      sessions: services.sessions,
      challengeLimiter: options.authRateLimiters?.challenge,
      verifyLimiter: options.authRateLimiters?.verify
    });
  }

  app.decorate("services", services);

  // Graceful shutdown: release the database connection pool when the
  // Fastify instance closes. Injected fakes without $disconnect are skipped.
  app.addHook("onClose", async () => {
    await database.$disconnect?.();
  });

  return app;
}
