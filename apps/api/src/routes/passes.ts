import type { FastifyPluginAsync } from "fastify";
import type { SessionService } from "../modules/auth/session.service.js";
import type { PassDefinitionService } from "../modules/passes/pass-definition.service.js";
import type { PassService } from "../modules/passes/pass.service.js";
import type {
  PassDefinition,
  PassDefinitionPage,
  PassPage,
  PassView
} from "../modules/passes/types.js";
import { requireAuth } from "../plugins/authentication.js";

export interface PassRoutesOptions {
  passDefinitions: PassDefinitionService;
  passes: PassService;
  sessions: SessionService;
}

// --- JSON schemas ---------------------------------------------------------

const isoDate = { type: "string", format: "date-time" } as const;

const passDefinitionSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "communityId",
    "name",
    "description",
    "state",
    "defaultValiditySeconds",
    "createdAt",
    "updatedAt"
  ],
  properties: {
    id: { type: "string" },
    communityId: { type: "string" },
    name: { type: "string" },
    description: { type: ["string", "null"] },
    state: { type: "string", enum: ["active", "inactive"] },
    defaultValiditySeconds: { type: ["integer", "null"] },
    createdAt: isoDate,
    updatedAt: isoDate
  }
} as const;

const passDefinitionPageSchema = {
  type: "object",
  additionalProperties: false,
  required: ["items", "nextCursor"],
  properties: {
    items: { type: "array", items: passDefinitionSchema },
    nextCursor: { type: ["string", "null"] }
  }
} as const;

const passValiditySchema = {
  type: "object",
  additionalProperties: false,
  required: ["valid", "reason"],
  properties: {
    valid: { type: "boolean" },
    reason: {
      type: ["string", "null"],
      enum: [
        "NOT_YET_VALID",
        "EXPIRED",
        "SUSPENDED",
        "REVOKED",
        "MEMBERSHIP_INACTIVE",
        "UNKNOWN_STATE",
        null
      ]
    }
  }
} as const;

const passSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "communityId",
    "passDefinitionId",
    "memberId",
    "issuedByMemberId",
    "state",
    "issuedAt",
    "validFrom",
    "expiresAt",
    "revokedAt",
    "createdAt",
    "updatedAt",
    "validity"
  ],
  properties: {
    id: { type: "string" },
    communityId: { type: "string" },
    passDefinitionId: { type: "string" },
    memberId: { type: "string" },
    issuedByMemberId: { type: "string" },
    state: { type: "string", enum: ["active", "suspended", "revoked"] },
    issuedAt: isoDate,
    validFrom: isoDate,
    expiresAt: { type: ["string", "null"], format: "date-time" },
    revokedAt: { type: ["string", "null"], format: "date-time" },
    createdAt: isoDate,
    updatedAt: isoDate,
    validity: passValiditySchema
  }
} as const;

const passPageSchema = {
  type: "object",
  additionalProperties: false,
  required: ["items", "nextCursor"],
  properties: {
    items: { type: "array", items: passSchema },
    nextCursor: { type: ["string", "null"] }
  }
} as const;

const communityParamsSchema = {
  type: "object",
  additionalProperties: false,
  required: ["communityId"],
  properties: { communityId: { type: "string", minLength: 1 } }
} as const;

const definitionParamsSchema = {
  type: "object",
  additionalProperties: false,
  required: ["communityId", "definitionId"],
  properties: {
    communityId: { type: "string", minLength: 1 },
    definitionId: { type: "string", minLength: 1 }
  }
} as const;

const passParamsSchema = {
  type: "object",
  additionalProperties: false,
  required: ["communityId", "passId"],
  properties: {
    communityId: { type: "string", minLength: 1 },
    passId: { type: "string", minLength: 1 }
  }
} as const;

const listQuerySchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    cursor: { type: "string" },
    limit: { anyOf: [{ type: "integer" }, { type: "string" }] }
  }
} as const;

const passListQuerySchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    cursor: { type: "string" },
    limit: { anyOf: [{ type: "integer" }, { type: "string" }] },
    memberId: { type: "string", minLength: 1 },
    passDefinitionId: { type: "string", minLength: 1 },
    state: { type: "string", enum: ["active", "suspended", "revoked"] }
  }
} as const;

const createDefinitionBodySchema = {
  type: "object",
  additionalProperties: false,
  required: ["name"],
  properties: {
    name: { type: "string" },
    description: { anyOf: [{ type: "string" }, { type: "null" }] },
    defaultValiditySeconds: {
      anyOf: [{ type: "integer" }, { type: "null" }]
    }
  }
} as const;

const updateDefinitionBodySchema = {
  type: "object",
  additionalProperties: false,
  minProperties: 1,
  properties: {
    name: { type: "string" },
    description: { anyOf: [{ type: "string" }, { type: "null" }] },
    state: { type: "string", enum: ["active", "inactive"] },
    defaultValiditySeconds: {
      anyOf: [{ type: "integer" }, { type: "null" }]
    }
  }
} as const;

const issueBodySchema = {
  type: "object",
  additionalProperties: false,
  required: ["passDefinitionId", "memberId"],
  properties: {
    passDefinitionId: { type: "string", minLength: 1 },
    memberId: { type: "string", minLength: 1 },
    validFrom: { type: "string", format: "date-time" },
    expiresAt: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] }
  }
} as const;

const passStateBodySchema = {
  type: "object",
  additionalProperties: false,
  required: ["state"],
  properties: {
    state: { type: "string", enum: ["active", "suspended", "revoked"] }
  }
} as const;

// --- Serialisation ---------------------------------------------------------

function serializeDefinition(d: PassDefinition) {
  return {
    id: d.id,
    communityId: d.communityId,
    name: d.name,
    description: d.description,
    state: d.state,
    defaultValiditySeconds: d.defaultValiditySeconds,
    createdAt: d.createdAt.toISOString(),
    updatedAt: d.updatedAt.toISOString()
  };
}

function serializeDefinitionPage(page: PassDefinitionPage) {
  return {
    items: page.items.map(serializeDefinition),
    nextCursor: page.nextCursor
  };
}

function serializePass(p: PassView) {
  return {
    id: p.id,
    communityId: p.communityId,
    passDefinitionId: p.passDefinitionId,
    memberId: p.memberId,
    issuedByMemberId: p.issuedByMemberId,
    state: p.state,
    issuedAt: p.issuedAt.toISOString(),
    validFrom: p.validFrom.toISOString(),
    expiresAt: p.expiresAt ? p.expiresAt.toISOString() : null,
    revokedAt: p.revokedAt ? p.revokedAt.toISOString() : null,
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
    validity: p.validity
  };
}

function serializePassPage(page: PassPage) {
  return { items: page.items.map(serializePass), nextCursor: page.nextCursor };
}

/**
 * Pass lifecycle HTTP API: community-scoped PassDefinitions and issued
 * Passes under `/v1/communities/:communityId`, plus holder
 * self-service at `/v1/me/passes`.
 *
 * All routes require a bearer session. Permission enforcement lives in
 * the application services against current persisted state; denials
 * are concealed as 404. Routes perform transport validation and
 * serialisation only — no Prisma, no permission logic.
 */
export const passRoutes: FastifyPluginAsync<PassRoutesOptions> = async (
  app,
  options
) => {
  app.addHook("preHandler", requireAuth(options.sessions));

  // --- Pass definitions -----------------------------------------------------

  app.post(
    "/v1/communities/:communityId/pass-definitions",
    {
      schema: {
        tags: ["passes"],
        summary: "Create a pass definition",
        description:
          "Creates a reusable PassDefinition for the community. Requires passes:manage. An active definition permits issuance; inactive blocks new issuance without affecting existing Passes.",
        params: communityParamsSchema,
        body: createDefinitionBodySchema,
        response: { 201: passDefinitionSchema }
      }
    },
    async (request, reply) => {
      const { communityId } = request.params as { communityId: string };
      const definition = await options.passDefinitions.create(
        request.auth!,
        communityId,
        request.body
      );
      return reply.status(201).send(serializeDefinition(definition));
    }
  );

  app.get(
    "/v1/communities/:communityId/pass-definitions",
    {
      schema: {
        tags: ["passes"],
        summary: "List pass definitions",
        description:
          "Returns pass definitions for the community. Requires passes:read. Keyset-paginated.",
        params: communityParamsSchema,
        querystring: listQuerySchema,
        response: { 200: passDefinitionPageSchema }
      }
    },
    async (request) => {
      const { communityId } = request.params as { communityId: string };
      const page = await options.passDefinitions.list(
        request.auth!,
        communityId,
        request.query
      );
      return serializeDefinitionPage(page);
    }
  );

  app.get(
    "/v1/communities/:communityId/pass-definitions/:definitionId",
    {
      schema: {
        tags: ["passes"],
        summary: "Get a pass definition",
        description: "Returns one pass definition. Requires passes:read.",
        params: definitionParamsSchema,
        response: { 200: passDefinitionSchema }
      }
    },
    async (request) => {
      const { communityId, definitionId } = request.params as {
        communityId: string;
        definitionId: string;
      };
      const definition = await options.passDefinitions.getById(
        request.auth!,
        communityId,
        definitionId
      );
      return serializeDefinition(definition);
    }
  );

  app.patch(
    "/v1/communities/:communityId/pass-definitions/:definitionId",
    {
      schema: {
        tags: ["passes"],
        summary: "Update a pass definition",
        description:
          "Updates name, description, defaultValiditySeconds and/or lifecycle state (active/inactive). Requires passes:manage. State transitions are validated; deactivation blocks new issuance only.",
        params: definitionParamsSchema,
        body: updateDefinitionBodySchema,
        response: { 200: passDefinitionSchema }
      }
    },
    async (request) => {
      const { communityId, definitionId } = request.params as {
        communityId: string;
        definitionId: string;
      };
      const definition = await options.passDefinitions.update(
        request.auth!,
        communityId,
        definitionId,
        request.body
      );
      return serializeDefinition(definition);
    }
  );

  // --- Issued passes ---------------------------------------------------------

  app.post(
    "/v1/communities/:communityId/passes",
    {
      schema: {
        tags: ["passes"],
        summary: "Issue a pass",
        description:
          "Issues an off-chain Pass to an eligible community member (active membership required, active definition required, no live duplicate). Requires passes:manage. The issuer is the authenticated principal — never request-supplied.",
        params: communityParamsSchema,
        body: issueBodySchema,
        response: { 201: passSchema }
      }
    },
    async (request, reply) => {
      const { communityId } = request.params as { communityId: string };
      const pass = await options.passes.issue(
        request.auth!,
        communityId,
        request.body
      );
      return reply.status(201).send(serializePass(pass));
    }
  );

  app.get(
    "/v1/communities/:communityId/passes",
    {
      schema: {
        tags: ["passes"],
        summary: "List issued passes",
        description:
          "Returns issued Passes for the community with optional memberId, passDefinitionId and state filters. Requires passes:read. Keyset-paginated. `state` is the persisted lifecycle state; derived temporal validity is reported per item.",
        params: communityParamsSchema,
        querystring: passListQuerySchema,
        response: { 200: passPageSchema }
      }
    },
    async (request) => {
      const { communityId } = request.params as { communityId: string };
      const page = await options.passes.list(
        request.auth!,
        communityId,
        request.query
      );
      return serializePassPage(page);
    }
  );

  app.get(
    "/v1/communities/:communityId/passes/:passId",
    {
      schema: {
        tags: ["passes"],
        summary: "Get an issued pass",
        description:
          "Returns one issued Pass including derived validity. Requires passes:read.",
        params: passParamsSchema,
        response: { 200: passSchema }
      }
    },
    async (request) => {
      const { communityId, passId } = request.params as {
        communityId: string;
        passId: string;
      };
      const pass = await options.passes.getById(
        request.auth!,
        communityId,
        passId
      );
      return serializePass(pass);
    }
  );

  app.patch(
    "/v1/communities/:communityId/passes/:passId/state",
    {
      schema: {
        tags: ["passes"],
        summary: "Update a pass state",
        description:
          "Applies a Pass lifecycle transition (active/suspended/revoked). Requires passes:manage. Revocation is terminal; revokedAt is persisted.",
        params: passParamsSchema,
        body: passStateBodySchema,
        response: { 200: passSchema }
      }
    },
    async (request) => {
      const { communityId, passId } = request.params as {
        communityId: string;
        passId: string;
      };
      const pass = await options.passes.setState(
        request.auth!,
        communityId,
        passId,
        request.body
      );
      return serializePass(pass);
    }
  );

  // --- Holder self-service ----------------------------------------------------

  app.get(
    "/v1/me/passes",
    {
      schema: {
        tags: ["passes"],
        summary: "List my passes",
        description:
          "Returns the authenticated wallet's own issued Passes across all communities, including suspended, expired and revoked history. Identity derives from the bearer token — no community permission required. Keyset-paginated.",
        querystring: listQuerySchema,
        response: { 200: passPageSchema }
      }
    },
    async (request) => {
      const page = await options.passes.listMine(
        request.auth!,
        request.query
      );
      return serializePassPage(page);
    }
  );
};
