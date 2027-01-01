import "fastify";
import type { AppServices } from "../container.js";
import type { AuthenticatedPrincipal } from "../modules/auth/types.js";

declare module "fastify" {
  interface FastifyRequest {
    correlationId: string;
    /**
     * Set by the authentication preHandler on protected routes. Optional
     * at the type level because public routes never populate it.
     */
    auth?: AuthenticatedPrincipal;
  }

  interface FastifyInstance {
    services: AppServices;
  }
}
