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

/**
 * Name of the initial administrator RoleDefinition created atomically
 * with every publicly created Community. The name is a label only — it
 * grants nothing by itself; privileges come exclusively from the
 * explicitly persisted `permissions` list.
 */
export const COMMUNITY_OWNER_ROLE_NAME = "owner";

/**
 * Permissions granted to the initial community owner: the complete MVP
 * permission vocabulary, persisted explicitly (never via wildcards or
 * name-based inference).
 */
export const COMMUNITY_OWNER_PERMISSIONS: readonly CommunityPermission[] =
  COMMUNITY_PERMISSIONS;

/**
 * Permissions that make a member an "effective administrator" for the
 * last-administrator invariant: the authority needed to see the
 * Community and fully recover member/role administration.
 *
 * `community:update` is deliberately NOT required — metadata updates
 * are not needed to recover administrative control (the Community
 * owner retains it anyway). Effective authority is the UNION of
 * permissions across all of the member's role assignments, matching
 * `AuthorisationService` semantics.
 */
export const EFFECTIVE_ADMIN_PERMISSIONS: readonly CommunityPermission[] = [
  "community:read",
  "members:read",
  "members:manage",
  "roles:read",
  "roles:manage"
];

const PERMISSION_SET: ReadonlySet<string> = new Set(COMMUNITY_PERMISSIONS);

export function isCommunityPermission(value: unknown): value is CommunityPermission {
  return typeof value === "string" && PERMISSION_SET.has(value);
}

/** Filters a persisted permission list down to the known vocabulary. */
export function knownPermissions(values: readonly string[]): CommunityPermission[] {
  return values.filter(isCommunityPermission);
}
