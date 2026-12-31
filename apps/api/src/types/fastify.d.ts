import "fastify";
import type { AppServices } from "../container.js";

declare module "fastify" {
  interface FastifyRequest {
    correlationId: string;
  }

  interface FastifyInstance {
    services: AppServices;
  }
}
