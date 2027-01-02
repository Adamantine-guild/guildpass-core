import Fastify from "fastify";
import swagger from "@fastify/swagger";
import {
  PINO_REDACT_PATHS,
  REDACTED,
  redactLogObject,
  serializeErrorForLog
} from "./logging/redact.js";
import { correlationPlugin } from "./plugins/correlation.js";
import { registerErrorHandling } from "./errors/error-handler.js";
import { healthRoutes } from "./routes/health.js";
import { authRoutes } from "./routes/auth.js";
import { communityRoutes } from "./routes/communities.js";
import { communityAdminRoutes } from "./routes/community-admin.js";
import { passRoutes } from "./routes/passes.js";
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
  /** Optional process-local limiter for POST /v1/communities (tests). */
  communityCreateLimiter?: RateLimiter;
  /**
   * Optional pino destination stream (mainly for tests asserting on
   * emitted log records).
   */
  logStream?: { write(chunk: string): void };
}

export function buildApp(options: BuildAppOptions = {}) {
  const app = Fastify({
    // Structured logging with credential redaction: pino drops
    // sensitive header/field values outright, and every log object is
    // deep-sanitised so secrets embedded in error messages or stacks
    // can never reach the log stream.
    logger: {
      level: process.env.LOG_LEVEL ?? "info",
      redact: { paths: [...PINO_REDACT_PATHS], censor: REDACTED },
      formatters: { log: redactLogObject },
      serializers: { err: serializeErrorForLog },
      ...(options.logStream ? { stream: options.logStream } : {})
    },
    ajv: {
      customOptions: {
        // Deterministic validation: no silent scalar coercion and no
        // silent removal of undeclared properties. Security-relevant
        // unknown fields must produce a 400, never be stripped.
        coerceTypes: false,
        removeAdditional: false
      }
    }
  });

  const database = options.database ?? prisma;
  const services = options.services ?? createServices(prisma);

  registerErrorHandling(app);
  app.register(correlationPlugin);

  // Machine-readable OpenAPI contract, generated from the actual
  // registered route schemas (no interactive docs UI is exposed).
  app.register(swagger, {
    openapi: {
      info: {
        title: "GuildPass Core API",
        description:
          "GuildPass Core V2 HTTP API. All /v1 business endpoints require a SEP-10 wallet bearer token; infrastructure endpoints (/health, /ready) are unauthenticated.",
        version: "1.0.0"
      },
      components: {
        securitySchemes: {
          bearerAuth: {
            type: "http",
            scheme: "bearer",
            bearerFormat: "JWT"
          }
        }
      }
    }
  });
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

  // Versioned Community API: requires session auth (services.sessions)
  // plus the composed community workflows. Without auth configuration
  // the routes are not registered at all.
  if (
    services.sessions &&
    services.communityCreation &&
    services.communityAccess
  ) {
    app.register(communityRoutes, {
      creation: services.communityCreation,
      access: services.communityAccess,
      sessions: services.sessions,
      createLimiter: options.communityCreateLimiter
    });
  }

  // Community administration API (members, memberships, roles,
  // assignments): same auth + service composition requirement.
  if (services.sessions && services.members && services.roles) {
    app.register(communityAdminRoutes, {
      members: services.members,
      roles: services.roles,
      sessions: services.sessions
    });
  }

  // Pass lifecycle API (definitions, issued passes, holder
  // self-service): same auth + service composition requirement.
  if (
    services.sessions &&
    services.passDefinitions &&
    services.passes
  ) {
    app.register(passRoutes, {
      passDefinitions: services.passDefinitions,
      passes: services.passes,
      sessions: services.sessions
    });
  }

  // Static OpenAPI document derived from the registered route schemas.
  // Unauthenticated JSON only — no interactive documentation UI.
  app.get("/openapi.json", async () => app.swagger());

  app.decorate("services", services);

  // Graceful shutdown: release the database connection pool when the
  // Fastify instance closes. Injected fakes without $disconnect are skipped.
  app.addHook("onClose", async () => {
    await database.$disconnect?.();
  });

  return app;
}
