import Fastify from "fastify";
import { correlationPlugin } from "./plugins/correlation.js";
import { registerErrorHandling } from "./errors/error-handler.js";
import { healthRoutes } from "./routes/health.js";
import { prisma } from "./infrastructure/database/client.js";
import type { DatabaseClient } from "./infrastructure/database/client.js";

export interface BuildAppOptions {
  /**
   * Database client used by readiness probes (and, later, repositories).
   * Defaults to the shared Prisma singleton; tests should inject a fake.
   */
  database?: DatabaseClient;
  /** Override the readiness probe timeout (mainly for tests). */
  readinessTimeoutMs?: number;
}

export function buildApp(options: BuildAppOptions = {}) {
  const app = Fastify({
    logger: true
  });

  const database = options.database ?? prisma;

  registerErrorHandling(app);
  app.register(correlationPlugin);
  app.register(healthRoutes, {
    database,
    readinessTimeoutMs: options.readinessTimeoutMs
  });

  // Graceful shutdown: release the database connection pool when the
  // Fastify instance closes. Injected fakes without $disconnect are skipped.
  app.addHook("onClose", async () => {
    await database.$disconnect?.();
  });

  return app;
}
