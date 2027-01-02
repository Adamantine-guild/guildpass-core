export const BUILT_IN_ROLES = [
  "admin",
  "member",
  "contributor"
] as const;

export type BuiltInRole =
  (typeof BUILT_IN_ROLES)[number];

export interface RoleDefinition {
  id: string;
  communityId: string;
  name: string;
  description: string | null;
  /**
   * Explicit permission vocabulary persisted on the role. Role names
   * carry no implicit authority; only listed permissions are granted.
   */
  permissions: string[];
  createdAt: Date;
  updatedAt: Date;
}

export interface RoleAssignment {
  id: string;
  memberId: string;
  roleDefinitionId: string;
  communityId: string;
  createdAt: Date;
  updatedAt: Date;
}
