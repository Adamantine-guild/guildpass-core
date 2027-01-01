import type {
  RoleAssignment,
  RoleDefinition,
  RolePage
} from "./types.js";
import type { AdminCursor } from "./types.js";

/**
 * Persistence boundary for RoleDefinitions and RoleAssignments.
 * Framework- and Prisma-free; all queries are community-scoped and
 * rely on the existing compound foreign keys for isolation.
 */
export interface RoleRepository {
  create(input: {
    communityId: string;
    name: string;
    description: string | null;
    permissions: string[];
  }): Promise<RoleDefinition>;

  findById(communityId: string, roleId: string): Promise<RoleDefinition | null>;

  list(
    communityId: string,
    query: { cursor: AdminCursor | null; limit: number }
  ): Promise<RolePage>;

  /**
   * Updates mutable role fields. Returns null when the role does not
   * exist. Duplicate (communityId, name) must surface as CONFLICT.
   */
  update(
    communityId: string,
    roleId: string,
    patch: {
      name?: string;
      description?: string | null;
      permissions?: string[];
    }
  ): Promise<RoleDefinition | null>;

  /**
   * Deletes a RoleDefinition. RoleAssignments cascade via the existing
   * compound foreign key — callers MUST run the last-administrator
   * guard inside the same transaction before/after this call.
   */
  remove(communityId: string, roleId: string): Promise<boolean>;

  /**
   * Creates a RoleAssignment for (memberId, roleDefinitionId) inside
   * the caller's transaction. Duplicate pairs must surface as
   * AppError CONFLICT.
   */
  assignRole(input: {
    communityId: string;
    memberId: string;
    roleDefinitionId: string;
  }): Promise<RoleAssignment>;

  /**
   * Removes the assignment for (memberId, roleDefinitionId).
   * Returns false when no such assignment exists.
   */
  unassignRole(
    communityId: string,
    memberId: string,
    roleDefinitionId: string
  ): Promise<boolean>;
}
