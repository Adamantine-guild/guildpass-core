import type { Community } from "./types.js";

/**
 * Persistence boundary for atomic Community ownership bootstrap.
 *
 * Framework- and Prisma-free. The implementation must create the
 * Community, the creator's Member record, an active Membership, the
 * owner RoleDefinition and the RoleAssignment in ONE database
 * transaction — a Community must never exist without its initial
 * administrator.
 */
export interface CommunityBootstrapRepository {
  createCommunityWithOwner(input: {
    name: string;
    slug: string;
    /** Wallet id of the authenticated creator — never client-supplied. */
    walletId: string;
    ownerRoleName: string;
    ownerPermissions: readonly string[];
  }): Promise<Community>;
}
