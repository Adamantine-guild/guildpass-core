import type {
  Member,
  Membership,
  MembershipState,
  RoleAssignment,
  RoleDefinition
} from "@guildpass/shared-types";

/**
 * Community administration domain contracts (members, memberships,
 * roles, role assignments). Framework-independent: no Fastify, no
 * Prisma types.
 */

export type {
  Member,
  Membership,
  MembershipState,
  RoleAssignment,
  RoleDefinition
};

/** Wallet identity embedded in member views (never secrets). */
export interface MemberWalletView {
  id: string;
  address: string;
  network: string;
}

/** Role reference embedded in member views (id + label only). */
export interface MemberRoleRef {
  id: string;
  name: string;
}

/** Full member view returned by member endpoints. */
export interface MemberView extends Member {
  wallet: MemberWalletView;
  membership: Membership | null;
  roles: MemberRoleRef[];
}

export interface MemberPage {
  items: MemberView[];
  nextCursor: string | null;
}

export interface RolePage {
  items: RoleDefinition[];
  nextCursor: string | null;
}

/** Decoded keyset position reused for member/role listing. */
export interface AdminCursor {
  createdAt: Date;
  id: string;
}
