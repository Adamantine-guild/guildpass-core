/**
 * Community permission vocabulary (MVP).
 *
 * Permissions are explicit data stored on RoleDefinition.permissions —
 * role names never imply privileges. Unknown strings persisted in the
 * database simply match nothing and grant no access.
 */
export const COMMUNITY_PERMISSIONS = [
  "community:read",
  "community:update",
  "members:read",
  "members:manage",
  "roles:read",
  "roles:manage",
  "passes:read",
  "passes:manage",
  "access:manage",
  "activity:read"
] as const;

export type CommunityPermission = (typeof COMMUNITY_PERMISSIONS)[number];

const PERMISSION_SET: ReadonlySet<string> = new Set(COMMUNITY_PERMISSIONS);

export function isCommunityPermission(value: unknown): value is CommunityPermission {
  return typeof value === "string" && PERMISSION_SET.has(value);
}

/** Filters a persisted permission list down to the known vocabulary. */
export function knownPermissions(values: readonly string[]): CommunityPermission[] {
  return values.filter(isCommunityPermission);
}
