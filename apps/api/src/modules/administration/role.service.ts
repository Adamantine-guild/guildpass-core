import { AppError } from "../../errors/app-error.js";
import { AuthorisationService } from "../authorisation/authorisation.service.js";
import type { AuthenticatedPrincipal } from "../auth/types.js";
import type { RoleRepository } from "./role.repository.js";
import type { MemberRepository } from "./member.repository.js";
import type { AdministrationUnitOfWork } from "./unit-of-work.js";
import type {
  RoleAssignment,
  RoleDefinition,
  RolePage
} from "./types.js";
import { withAdministratorGuard } from "./admin-guard.js";
import { parseCommunityListQuery } from "../communities/pagination.js";
import {
  parseAssignRoleInput,
  parseCreateRoleInput,
  parseUpdateRoleInput
} from "./validation.js";
import {
  assertWithinActorAuthority,
  communityNotFound,
  requireCommunityId
} from "./member.service.js";

/**
 * RoleDefinition and RoleAssignment application service.
 *
 * Same authorisation and concealment model as MemberService: every
 * method authorises against current persisted state; denials produce
 * RESOURCE_NOT_FOUND. Mutations run in ONE Serializable transaction.
 *
 * Privilege-granting policy (no escalation):
 * - Creating or updating a role requires `roles:manage` AND the new
 *   permission set must be a subset of the actor's own granted
 *   permissions.
 * - Assigning a role requires `roles:manage` AND the role's permission
 *   set must be a subset of the actor's own granted permissions.
 * - Onboarding with initial roles follows the same rule (MemberService).
 *
 * Destructive-authority policy (Phase 06.1): an actor may not modify,
 * delete, or remove assignments of a role whose CURRENT permission set
 * exceeds the actor's own — a limited role manager cannot weaken,
 * rename, delete or strip a more privileged role. Membership mutations
 * follow the equivalent member-level boundary (MemberService).
 *
 * Role names are labels only — they grant nothing by themselves.
 */
export class RoleService {
  private readonly now: () => Date;

  constructor(
    private readonly roles: RoleRepository,
    private readonly members: MemberRepository,
    private readonly unitOfWork: AdministrationUnitOfWork,
    private readonly authorisation: AuthorisationService,
    options: { now?: () => Date } = {}
  ) {
    this.now = options.now ?? (() => new Date());
  }

  async list(
    principal: AuthenticatedPrincipal,
    communityId: string,
    query: unknown = {}
  ): Promise<RolePage> {
    const id = requireCommunityId(communityId);
    const { cursor, limit } = parseCommunityListQuery(query);
    await this.requirePermission(principal, id, "roles:read");
    return this.roles.list(id, { cursor, limit });
  }

  async getById(
    principal: AuthenticatedPrincipal,
    communityId: string,
    roleId: string
  ): Promise<RoleDefinition> {
    const id = requireCommunityId(communityId);
    const rid = requireRoleId(roleId);
    await this.requirePermission(principal, id, "roles:read");
    const role = await this.roles.findById(id, rid);
    if (!role) {
      throw new AppError("RESOURCE_NOT_FOUND", "Role not found.");
    }
    return role;
  }

  async create(
    principal: AuthenticatedPrincipal,
    communityId: string,
    input: unknown
  ): Promise<RoleDefinition> {
    const id = requireCommunityId(communityId);
    const data = parseCreateRoleInput(input);

    return this.unitOfWork.run(async (scope) => {
      await scope.lockCommunity(id);
      const authz = new AuthorisationService(scope.authorisation);
      const decision = await authz.authorize(principal, id, "roles:manage");
      if (!decision.allowed) {
        throw communityNotFound();
      }
      assertWithinActorAuthority(
        data.permissions,
        new Set(decision.permissions)
      );
      return scope.roles.create({ communityId: id, ...data });
    });
  }

  async update(
    principal: AuthenticatedPrincipal,
    communityId: string,
    roleId: string,
    input: unknown
  ): Promise<RoleDefinition> {
    const id = requireCommunityId(communityId);
    const rid = requireRoleId(roleId);
    const patch = parseUpdateRoleInput(input);

    return this.unitOfWork.run(async (scope) => {
      // Fresh clock per transaction attempt.
      const now = this.now();
      await scope.lockCommunity(id);
      const authz = new AuthorisationService(scope.authorisation);
      const decision = await authz.authorize(principal, id, "roles:manage");
      if (!decision.allowed) {
        throw communityNotFound();
      }
      const role = await scope.roles.findById(id, rid);
      if (!role) {
        throw new AppError("RESOURCE_NOT_FOUND", "Role not found.");
      }
      const actorPermissions = new Set(decision.permissions);
      // Destructive boundary: a role whose current permissions exceed
      // the actor's cannot be modified at all — not even renamed or
      // weakened — by a less privileged manager.
      assertWithinActorAuthority(role.permissions, actorPermissions);
      if (patch.permissions !== undefined) {
        assertWithinActorAuthority(patch.permissions, actorPermissions);
      }

      // The administrator guard runs on every role update: permission
      // changes can strip the last durable administrator, and the
      // guard is a no-op for name/description-only changes.
      return withAdministratorGuard(scope, id, now, async () => {
        const updated = await scope.roles.update(id, rid, patch);
        if (!updated) {
          throw new AppError("RESOURCE_NOT_FOUND", "Role not found.");
        }
        return updated;
      });
    });
  }

  /**
   * Deletes a RoleDefinition; its RoleAssignments cascade via the
   * compound foreign key. The last-administrator guard runs inside the
   * same transaction so a deletion that would eliminate the final
   * effective administrator is rejected and rolled back.
   */
  async remove(
    principal: AuthenticatedPrincipal,
    communityId: string,
    roleId: string
  ): Promise<void> {
    const id = requireCommunityId(communityId);
    const rid = requireRoleId(roleId);

    await this.unitOfWork.run(async (scope) => {
      const now = this.now();
      await scope.lockCommunity(id);
      const authz = new AuthorisationService(scope.authorisation);
      const decision = await authz.authorize(principal, id, "roles:manage");
      if (!decision.allowed) {
        throw communityNotFound();
      }
      const role = await scope.roles.findById(id, rid);
      if (!role) {
        throw new AppError("RESOURCE_NOT_FOUND", "Role not found.");
      }
      // Destructive boundary: cannot delete a role whose permissions
      // exceed the actor's own authority.
      assertWithinActorAuthority(
        role.permissions,
        new Set(decision.permissions)
      );
      await withAdministratorGuard(scope, id, now, async () => {
        const removed = await scope.roles.remove(id, rid);
        if (!removed) {
          throw new AppError("RESOURCE_NOT_FOUND", "Role not found.");
        }
      });
    });
  }

  /**
   * Assigns a same-community role to a member. Requires roles:manage
   * and the no-escalation rule: the role's permissions must be a subset
   * of the actor's own granted permissions.
   */
  async assign(
    principal: AuthenticatedPrincipal,
    communityId: string,
    memberId: string,
    input: unknown
  ): Promise<RoleAssignment> {
    const id = requireCommunityId(communityId);
    const mid = requireMemberId(memberId);
    const { roleId } = parseAssignRoleInput(input);

    return this.unitOfWork.run(async (scope) => {
      await scope.lockCommunity(id);
      const authz = new AuthorisationService(scope.authorisation);
      const decision = await authz.authorize(principal, id, "roles:manage");
      if (!decision.allowed) {
        throw communityNotFound();
      }
      const member = await scope.members.findById(id, mid);
      if (!member) {
        throw new AppError("RESOURCE_NOT_FOUND", "Member not found.");
      }
      const role = await scope.roles.findById(id, roleId);
      if (!role) {
        throw new AppError("RESOURCE_NOT_FOUND", "Role not found.");
      }
      assertWithinActorAuthority(
        role.permissions,
        new Set(decision.permissions)
      );
      return scope.roles.assignRole({
        communityId: id,
        memberId: mid,
        roleDefinitionId: roleId
      });
    });
  }

  /**
   * Removes a role assignment. Requires roles:manage; the
   * last-administrator guard prevents removing the final effective
   * administrator's qualifying assignment.
   */
  async unassign(
    principal: AuthenticatedPrincipal,
    communityId: string,
    memberId: string,
    roleId: string
  ): Promise<void> {
    const id = requireCommunityId(communityId);
    const mid = requireMemberId(memberId);
    const rid = requireRoleId(roleId);

    await this.unitOfWork.run(async (scope) => {
      const now = this.now();
      await scope.lockCommunity(id);
      const authz = new AuthorisationService(scope.authorisation);
      const decision = await authz.authorize(principal, id, "roles:manage");
      if (!decision.allowed) {
        throw communityNotFound();
      }
      const role = await scope.roles.findById(id, rid);
      if (!role) {
        throw new AppError("RESOURCE_NOT_FOUND", "Role not found.");
      }
      // Destructive boundary: cannot strip an assignment of a role
      // whose permissions exceed the actor's own authority.
      assertWithinActorAuthority(
        role.permissions,
        new Set(decision.permissions)
      );
      await withAdministratorGuard(scope, id, now, async () => {
        const removed = await scope.roles.unassignRole(id, mid, rid);
        if (!removed) {
          throw new AppError("RESOURCE_NOT_FOUND", "Role assignment not found.");
        }
      });
    });
  }

  private async requirePermission(
    principal: AuthenticatedPrincipal,
    communityId: string,
    permission: "roles:read"
  ): Promise<void> {
    const decision = await this.authorisation.authorize(
      principal,
      communityId,
      permission
    );
    if (!decision.allowed) {
      throw communityNotFound();
    }
  }
}

function requireRoleId(id: unknown): string {
  if (typeof id !== "string" || id.trim().length === 0) {
    throw new AppError("VALIDATION_FAILED", "Role id must be a non-empty string.");
  }
  return id;
}

function requireMemberId(id: unknown): string {
  if (typeof id !== "string" || id.trim().length === 0) {
    throw new AppError("VALIDATION_FAILED", "Member id must be a non-empty string.");
  }
  return id;
}
