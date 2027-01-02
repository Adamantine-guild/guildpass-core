import type { FastifyPluginAsync } from "fastify";
import type { SessionService } from "../modules/auth/session.service.js";
import type { MemberService } from "../modules/administration/member.service.js";
import type { RoleService } from "../modules/administration/role.service.js";
import type {
  MemberPage,
  MemberView,
  Membership,
  RoleAssignment,
  RoleDefinition,
  RolePage
} from "../modules/administration/types.js";
import { requireAuth } from "../plugins/authentication.js";

export interface CommunityAdminRoutesOptions {
  members: MemberService;
  roles: RoleService;
  sessions: SessionService;
}

// --- JSON schemas ---------------------------------------------------------

const isoDate = { type: "string", format: "date-time" } as const;

const membershipSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "memberId", "state", "expiresAt", "createdAt", "updatedAt"],
  properties: {
    id: { type: "string" },
    memberId: { type: "string" },
    state: { type: "string", enum: ["active", "suspended", "revoked"] },
    expiresAt: { type: ["string", "null"], format: "date-time" },
    createdAt: isoDate,
    updatedAt: isoDate
  }
} as const;

const memberSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "communityId",
    "walletId",
    "createdAt",
    "updatedAt",
    "wallet",
    "membership",
    "roles"
  ],
  properties: {
    id: { type: "string" },
    communityId: { type: "string" },
    walletId: { type: "string" },
    createdAt: isoDate,
    updatedAt: isoDate,
    wallet: {
      type: "object",
      additionalProperties: false,
      required: ["id", "address", "network"],
      properties: {
        id: { type: "string" },
        address: { type: "string" },
        network: { type: "string" }
      }
    },
    membership: { anyOf: [membershipSchema, { type: "null" }] },
    roles: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "name"],
        properties: {
          id: { type: "string" },
          name: { type: "string" }
        }
      }
    }
  }
} as const;

const memberPageSchema = {
  type: "object",
  additionalProperties: false,
  required: ["items", "nextCursor"],
  properties: {
    items: { type: "array", items: memberSchema },
    nextCursor: { type: ["string", "null"] }
  }
} as const;

const roleSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "communityId",
    "name",
    "description",
    "permissions",
    "createdAt",
    "updatedAt"
  ],
  properties: {
    id: { type: "string" },
    communityId: { type: "string" },
    name: { type: "string" },
    description: { type: ["string", "null"] },
    permissions: { type: "array", items: { type: "string" } },
    createdAt: isoDate,
    updatedAt: isoDate
  }
} as const;

const rolePageSchema = {
  type: "object",
  additionalProperties: false,
  required: ["items", "nextCursor"],
  properties: {
    items: { type: "array", items: roleSchema },
    nextCursor: { type: ["string", "null"] }
  }
} as const;

const assignmentSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "memberId",
    "roleDefinitionId",
    "communityId",
    "createdAt",
    "updatedAt"
  ],
  properties: {
    id: { type: "string" },
    memberId: { type: "string" },
    roleDefinitionId: { type: "string" },
    communityId: { type: "string" },
    createdAt: isoDate,
    updatedAt: isoDate
  }
} as const;

const communityParamsSchema = {
  type: "object",
  additionalProperties: false,
  required: ["communityId"],
  properties: { communityId: { type: "string", minLength: 1 } }
} as const;

const memberParamsSchema = {
  type: "object",
  additionalProperties: false,
  required: ["communityId", "memberId"],
  properties: {
    communityId: { type: "string", minLength: 1 },
    memberId: { type: "string", minLength: 1 }
  }
} as const;

const roleParamsSchema = {
  type: "object",
  additionalProperties: false,
  required: ["communityId", "roleId"],
  properties: {
    communityId: { type: "string", minLength: 1 },
    roleId: { type: "string", minLength: 1 }
  }
} as const;

const assignmentParamsSchema = {
  type: "object",
  additionalProperties: false,
  required: ["communityId", "memberId", "roleId"],
  properties: {
    communityId: { type: "string", minLength: 1 },
    memberId: { type: "string", minLength: 1 },
    roleId: { type: "string", minLength: 1 }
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

const onboardBodySchema = {
  type: "object",
  additionalProperties: false,
  required: ["walletAddress"],
  properties: {
    walletAddress: { type: "string" },
    roleIds: {
      type: "array",
      maxItems: 20,
      items: { type: "string", minLength: 1 }
    }
  }
} as const;

const membershipPatchBodySchema = {
  type: "object",
  additionalProperties: false,
  minProperties: 1,
  properties: {
    state: { type: "string", enum: ["active", "suspended", "revoked"] },
    expiresAt: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] }
  }
} as const;

const createRoleBodySchema = {
  type: "object",
  additionalProperties: false,
  required: ["name", "permissions"],
  properties: {
    name: { type: "string" },
    description: { anyOf: [{ type: "string" }, { type: "null" }] },
    permissions: {
      type: "array",
      minItems: 1,
      items: { type: "string" }
    }
  }
} as const;

const updateRoleBodySchema = {
  type: "object",
  additionalProperties: false,
  minProperties: 1,
  properties: {
    name: { type: "string" },
    description: { anyOf: [{ type: "string" }, { type: "null" }] },
    permissions: {
      type: "array",
      minItems: 1,
      items: { type: "string" }
    }
  }
} as const;

const assignBodySchema = {
  type: "object",
  additionalProperties: false,
  required: ["roleId"],
  properties: { roleId: { type: "string", minLength: 1 } }
} as const;

// --- Serialisation ---------------------------------------------------------

function serializeMembership(m: Membership) {
  return {
    id: m.id,
    memberId: m.memberId,
    state: m.state,
    expiresAt: m.expiresAt ? m.expiresAt.toISOString() : null,
    createdAt: m.createdAt.toISOString(),
    updatedAt: m.updatedAt.toISOString()
  };
}

function serializeMember(member: MemberView) {
  return {
    id: member.id,
    communityId: member.communityId,
    walletId: member.walletId,
    createdAt: member.createdAt.toISOString(),
    updatedAt: member.updatedAt.toISOString(),
    wallet: member.wallet,
    membership: member.membership ? serializeMembership(member.membership) : null,
    roles: member.roles
  };
}

function serializeMemberPage(page: MemberPage) {
  return { items: page.items.map(serializeMember), nextCursor: page.nextCursor };
}

function serializeRole(role: RoleDefinition) {
  return {
    id: role.id,
    communityId: role.communityId,
    name: role.name,
    description: role.description,
    permissions: role.permissions,
    createdAt: role.createdAt.toISOString(),
    updatedAt: role.updatedAt.toISOString()
  };
}

function serializeRolePage(page: RolePage) {
  return { items: page.items.map(serializeRole), nextCursor: page.nextCursor };
}

function serializeAssignment(a: RoleAssignment) {
  return {
    id: a.id,
    memberId: a.memberId,
    roleDefinitionId: a.roleDefinitionId,
    communityId: a.communityId,
    createdAt: a.createdAt.toISOString(),
    updatedAt: a.updatedAt.toISOString()
  };
}

/**
 * Community administration HTTP API (members, memberships, roles,
 * role assignments) under `/v1/communities/:communityId`.
 *
 * All routes require a bearer session. Permission enforcement lives in
 * the application services against current persisted state; denials
 * are concealed as 404. Routes perform transport validation and
 * serialisation only — no Prisma, no permission logic.
 */
export const communityAdminRoutes: FastifyPluginAsync<CommunityAdminRoutesOptions> = async (
  app,
  options
) => {
  app.addHook("preHandler", requireAuth(options.sessions));

  // --- Members ------------------------------------------------------------

  app.get(
    "/v1/communities/:communityId/members",
    {
      schema: {
        tags: ["members"],
        summary: "List community members",
        description:
          "Returns members of the community (wallet identity, membership state, role labels). Requires members:read. Keyset-paginated.",
        params: communityParamsSchema,
        querystring: listQuerySchema,
        response: { 200: memberPageSchema }
      }
    },
    async (request) => {
      const { communityId } = request.params as { communityId: string };
      const page = await options.members.list(
        request.auth!,
        communityId,
        request.query
      );
      return serializeMemberPage(page);
    }
  );

  app.post(
    "/v1/communities/:communityId/members",
    {
      schema: {
        tags: ["members"],
        summary: "Onboard a wallet as a member",
        description:
          "Administrator-controlled onboarding: creates the Member record and an active Membership for a Stellar wallet address (find-or-created on the caller's network). Optional roleIds assign same-community roles; requires members:manage (+ roles:manage when roleIds are supplied) and the no-escalation permission rule.",
        params: communityParamsSchema,
        body: onboardBodySchema,
        response: { 201: memberSchema }
      }
    },
    async (request, reply) => {
      const { communityId } = request.params as { communityId: string };
      const member = await options.members.onboard(
        request.auth!,
        communityId,
        request.body
      );
      return reply.status(201).send(serializeMember(member));
    }
  );

  app.get(
    "/v1/communities/:communityId/members/:memberId",
    {
      schema: {
        tags: ["members"],
        summary: "Get a community member",
        description: "Returns one member with membership state and role labels. Requires members:read.",
        params: memberParamsSchema,
        response: { 200: memberSchema }
      }
    },
    async (request) => {
      const { communityId, memberId } = request.params as {
        communityId: string;
        memberId: string;
      };
      const member = await options.members.getById(
        request.auth!,
        communityId,
        memberId
      );
      return serializeMember(member);
    }
  );

  app.patch(
    "/v1/communities/:communityId/members/:memberId/membership",
    {
      schema: {
        tags: ["members"],
        summary: "Update a member's membership",
        description:
          "Applies a membership lifecycle transition (active/suspended/revoked) and/or sets or clears expiresAt. Requires members:manage. Operations that would eliminate the last effective administrator are rejected.",
        params: memberParamsSchema,
        body: membershipPatchBodySchema,
        response: { 200: membershipSchema }
      }
    },
    async (request) => {
      const { communityId, memberId } = request.params as {
        communityId: string;
        memberId: string;
      };
      const membership = await options.members.updateMembership(
        request.auth!,
        communityId,
        memberId,
        request.body
      );
      return serializeMembership(membership);
    }
  );

  // --- Roles ---------------------------------------------------------------

  app.get(
    "/v1/communities/:communityId/roles",
    {
      schema: {
        tags: ["roles"],
        summary: "List community roles",
        description:
          "Returns role definitions including their explicit permission lists. Requires roles:read. Keyset-paginated.",
        params: communityParamsSchema,
        querystring: listQuerySchema,
        response: { 200: rolePageSchema }
      }
    },
    async (request) => {
      const { communityId } = request.params as { communityId: string };
      const page = await options.roles.list(
        request.auth!,
        communityId,
        request.query
      );
      return serializeRolePage(page);
    }
  );

  app.post(
    "/v1/communities/:communityId/roles",
    {
      schema: {
        tags: ["roles"],
        summary: "Create a role",
        description:
          "Creates a RoleDefinition with an explicit permission set from the community vocabulary. Requires roles:manage; the permission set must be a subset of the actor's own permissions (no escalation).",
        params: communityParamsSchema,
        body: createRoleBodySchema,
        response: { 201: roleSchema }
      }
    },
    async (request, reply) => {
      const { communityId } = request.params as { communityId: string };
      const role = await options.roles.create(
        request.auth!,
        communityId,
        request.body
      );
      return reply.status(201).send(serializeRole(role));
    }
  );

  app.get(
    "/v1/communities/:communityId/roles/:roleId",
    {
      schema: {
        tags: ["roles"],
        summary: "Get a role",
        description: "Returns one role definition. Requires roles:read.",
        params: roleParamsSchema,
        response: { 200: roleSchema }
      }
    },
    async (request) => {
      const { communityId, roleId } = request.params as {
        communityId: string;
        roleId: string;
      };
      const role = await options.roles.getById(
        request.auth!,
        communityId,
        roleId
      );
      return serializeRole(role);
    }
  );

  app.patch(
    "/v1/communities/:communityId/roles/:roleId",
    {
      schema: {
        tags: ["roles"],
        summary: "Update a role",
        description:
          "Updates name, description and/or permissions. Requires roles:manage; permission changes must stay within the actor's own permissions and cannot eliminate the last effective administrator.",
        params: roleParamsSchema,
        body: updateRoleBodySchema,
        response: { 200: roleSchema }
      }
    },
    async (request) => {
      const { communityId, roleId } = request.params as {
        communityId: string;
        roleId: string;
      };
      const role = await options.roles.update(
        request.auth!,
        communityId,
        roleId,
        request.body
      );
      return serializeRole(role);
    }
  );

  app.delete(
    "/v1/communities/:communityId/roles/:roleId",
    {
      schema: {
        tags: ["roles"],
        summary: "Delete a role",
        description:
          "Deletes a RoleDefinition; its assignments cascade. Requires roles:manage. Rejected if it would eliminate the last effective administrator.",
        params: roleParamsSchema,
        response: { 204: { type: "null" } }
      }
    },
    async (request, reply) => {
      const { communityId, roleId } = request.params as {
        communityId: string;
        roleId: string;
      };
      await options.roles.remove(request.auth!, communityId, roleId);
      return reply.status(204).send();
    }
  );

  // --- Role assignments ------------------------------------------------------

  app.post(
    "/v1/communities/:communityId/members/:memberId/roles",
    {
      schema: {
        tags: ["roles"],
        summary: "Assign a role to a member",
        description:
          "Grants a same-community RoleDefinition to a member. Requires roles:manage; the role's permissions must be a subset of the actor's own permissions (no escalation).",
        params: memberParamsSchema,
        body: assignBodySchema,
        response: { 201: assignmentSchema }
      }
    },
    async (request, reply) => {
      const { communityId, memberId } = request.params as {
        communityId: string;
        memberId: string;
      };
      const assignment = await options.roles.assign(
        request.auth!,
        communityId,
        memberId,
        request.body
      );
      return reply.status(201).send(serializeAssignment(assignment));
    }
  );

  app.delete(
    "/v1/communities/:communityId/members/:memberId/roles/:roleId",
    {
      schema: {
        tags: ["roles"],
        summary: "Remove a role from a member",
        description:
          "Removes a role assignment. Requires roles:manage. Rejected if it would eliminate the last effective administrator.",
        params: assignmentParamsSchema,
        response: { 204: { type: "null" } }
      }
    },
    async (request, reply) => {
      const { communityId, memberId, roleId } = request.params as {
        communityId: string;
        memberId: string;
        roleId: string;
      };
      await options.roles.unassign(
        request.auth!,
        communityId,
        memberId,
        roleId
      );
      return reply.status(204).send();
    }
  );
};
