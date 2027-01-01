import type { FastifyPluginAsync } from "fastify";
import { RateLimiter } from "@guildpass/rate-limit";
import { AppError } from "../errors/app-error.js";
import { requireAuth } from "../plugins/authentication.js";
import type { SessionService } from "../modules/auth/session.service.js";
import type { CommunityCreationService } from "../modules/communities/community-creation.service.js";
import type { CommunityAccessService } from "../modules/communities/community-access.service.js";
import type { Community, CommunityPage } from "../modules/communities/types.js";

export interface CommunityRoutesOptions {
  creation: CommunityCreationService;
  access: CommunityAccessService;
  sessions: SessionService;
  /**
   * Process-local creation limiter. Community creation is the only
   * self-service write that mints ownership records, so it is bounded
   * per client IP. This limiter is NOT distributed — it protects a
   * single API instance only (same caveat as the auth limiters).
   */
  createLimiter?: RateLimiter;
}

const DEFAULT_CREATE_LIMIT = { limit: 10, windowMs: 60_000 };

async function enforceLimit(limiter: RateLimiter, key: string): Promise<void> {
  const decision = await limiter.check(key);
  if (!decision.allowed) {
    throw new AppError("RATE_LIMITED", "Too many requests. Try again later.");
  }
}

// --- JSON schemas (also feed the generated OpenAPI contract) -----------

const isoDate = { type: "string", format: "date-time" } as const;

const communitySchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "name", "slug", "createdAt", "updatedAt"],
  properties: {
    id: { type: "string" },
    name: { type: "string" },
    slug: { type: "string" },
    createdAt: isoDate,
    updatedAt: isoDate
  }
} as const;

const communityPageSchema = {
  type: "object",
  additionalProperties: false,
  required: ["items", "nextCursor"],
  properties: {
    items: { type: "array", items: communitySchema },
    nextCursor: { type: ["string", "null"] }
  }
} as const;

const createBodySchema = {
  type: "object",
  additionalProperties: false,
  required: ["name", "slug"],
  properties: {
    name: { type: "string" },
    slug: { type: "string" }
  }
} as const;

const updateBodySchema = {
  type: "object",
  additionalProperties: false,
  minProperties: 1,
  properties: {
    name: { type: "string" },
    slug: { type: "string" }
  }
} as const;

const communityIdParamsSchema = {
  type: "object",
  additionalProperties: false,
  required: ["communityId"],
  properties: {
    communityId: { type: "string", minLength: 1 }
  }
} as const;

const listQuerySchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    cursor: { type: "string" },
    // Query params arrive as strings; the service performs the strict
    // numeric/bounds validation and rejects anything else with 400.
    limit: { anyOf: [{ type: "integer" }, { type: "string" }] }
  }
} as const;

// --- Serialisation ------------------------------------------------------

function serializeCommunity(community: Community) {
  return {
    id: community.id,
    name: community.name,
    slug: community.slug,
    createdAt: community.createdAt.toISOString(),
    updatedAt: community.updatedAt.toISOString()
  };
}

function serializePage(page: CommunityPage) {
  return {
    items: page.items.map(serializeCommunity),
    nextCursor: page.nextCursor
  };
}

/**
 * Versioned Community HTTP API (`/v1`).
 *
 * All routes require a valid bearer session (plugin-level preHandler).
 * Authentication alone never grants Community access — every operation
 * enforces database-backed, community-scoped authorisation:
 *
 * - POST   /v1/communities          — create + atomic owner bootstrap (201)
 * - GET    /v1/communities          — list ONLY accessible communities
 * - GET    /v1/communities/:id      — community:read (404 concealment)
 * - PATCH  /v1/communities/:id      — community:update (404 concealment)
 *
 * Routes validate transport input and delegate ALL domain rules,
 * authorisation and persistence to the application services — no Prisma,
 * no permission logic, no transaction orchestration here.
 */
export const communityRoutes: FastifyPluginAsync<CommunityRoutesOptions> = async (
  app,
  options
) => {
  const createLimiter =
    options.createLimiter ?? new RateLimiter(DEFAULT_CREATE_LIMIT);

  app.addHook("preHandler", requireAuth(options.sessions));

  app.post(
    "/v1/communities",
    {
      schema: {
        tags: ["communities"],
        summary: "Create a community",
        description:
          "Creates a Community and atomically assigns the authenticated wallet as its initial administrator. The creator identity is derived exclusively from the bearer token; owner fields in the body are rejected.",
        body: createBodySchema,
        response: {
          201: communitySchema
        }
      }
    },
    async (request, reply) => {
      await enforceLimit(createLimiter, `communities:create:${request.ip}`);
      const principal = request.auth;
      if (!principal) {
        throw new AppError(
          "AUTHENTICATION_REQUIRED",
          "A bearer access token is required."
        );
      }
      const community = await options.creation.createCommunity(
        principal,
        request.body
      );
      return reply
        .status(201)
        .header("Location", `/v1/communities/${community.id}`)
        .send(serializeCommunity(community));
    }
  );

  app.get(
    "/v1/communities",
    {
      schema: {
        tags: ["communities"],
        summary: "List accessible communities",
        description:
          "Returns only Communities where the authenticated wallet has an active, unexpired membership and the community:read permission. Keyset-paginated over the authorised dataset.",
        querystring: listQuerySchema,
        response: {
          200: communityPageSchema
        }
      }
    },
    async (request) => {
      const principal = request.auth;
      if (!principal) {
        throw new AppError(
          "AUTHENTICATION_REQUIRED",
          "A bearer access token is required."
        );
      }
      const page = await options.access.list(principal, request.query);
      return serializePage(page);
    }
  );

  app.get(
    "/v1/communities/:communityId",
    {
      schema: {
        tags: ["communities"],
        summary: "Get a community",
        description:
          "Returns a Community when the caller holds community:read. Nonexistent and inaccessible communities both return 404 (resource concealment).",
        params: communityIdParamsSchema,
        response: {
          200: communitySchema
        }
      }
    },
    async (request) => {
      const principal = request.auth;
      if (!principal) {
        throw new AppError(
          "AUTHENTICATION_REQUIRED",
          "A bearer access token is required."
        );
      }
      const { communityId } = request.params as { communityId: string };
      const community = await options.access.getById(principal, communityId);
      return serializeCommunity(community);
    }
  );

  app.patch(
    "/v1/communities/:communityId",
    {
      schema: {
        tags: ["communities"],
        summary: "Update a community",
        description:
          "Updates name and/or slug when the caller holds community:update. The authorisation check and the update execute in one Serializable transaction. Inaccessible communities return 404.",
        params: communityIdParamsSchema,
        body: updateBodySchema,
        response: {
          200: communitySchema
        }
      }
    },
    async (request) => {
      const principal = request.auth;
      if (!principal) {
        throw new AppError(
          "AUTHENTICATION_REQUIRED",
          "A bearer access token is required."
        );
      }
      const { communityId } = request.params as { communityId: string };
      const community = await options.access.update(
        principal,
        communityId,
        request.body
      );
      return serializeCommunity(community);
    }
  );
};
