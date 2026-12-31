import Fastify from "fastify";
import { correlationPlugin } from "./plugins/correlation.js";
import { registerErrorHandling } from "./errors/error-handler.js";
import { healthRoutes } from "./routes/health.js";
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

  app.decorate("services", services);

  // Graceful shutdown: release the database connection pool when the
  // Fastify instance closes. Injected fakes without $disconnect are skipped.
  app.addHook("onClose", async () => {
    await database.$disconnect?.();
  });

  return app;
}
