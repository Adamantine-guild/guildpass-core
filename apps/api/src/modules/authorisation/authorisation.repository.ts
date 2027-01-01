/**
 * Persistence boundary for community authorisation lookups.
 * Framework- and Prisma-free.
 */

export interface MemberAccessContext {
  memberId: string;
  /** Union of permissions granted by the member's role assignments. */
  permissions: string[];
  membership: {
    state: string;
    expiresAt: Date | null;
  } | null;
}

export interface CommunityAccessContext {
  /** False when the target community does not exist. */
  communityExists: boolean;
  /** Null when the wallet has no Member record in this community. */
  member: MemberAccessContext | null;
}

export interface AuthorisationRepository {
  /**
   * Resolves, in one consistent read, whether the community exists and
   * what access the wallet's member record carries inside it.
   */
  getAccessContext(
    communityId: string,
    walletId: string
  ): Promise<CommunityAccessContext>;
}
