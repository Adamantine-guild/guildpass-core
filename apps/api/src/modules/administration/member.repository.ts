import type {
  MemberPage,
  MemberView,
  Membership,
  MembershipState
} from "./types.js";
import type { AdminCursor } from "./types.js";

/**
 * Persistence boundary for Members and Memberships.
 * Framework- and Prisma-free; all queries are community-scoped.
 */
export interface MemberRepository {
  /**
   * Atomically creates a Member AND its active Membership inside the
   * caller's transaction. Duplicate (communityId, walletId) must
   * surface as AppError CONFLICT — never check-then-create.
   */
  createWithMembership(input: {
    communityId: string;
    walletId: string;
    expiresAt?: Date | null;
  }): Promise<MemberView>;

  /** Member + wallet + membership + role refs, or null. */
  findById(communityId: string, memberId: string): Promise<MemberView | null>;

  /** Keyset-paginated member listing scoped to one community. */
  list(
    communityId: string,
    query: { cursor: AdminCursor | null; limit: number }
  ): Promise<MemberPage>;

  /**
   * Applies a membership patch (state and/or expiresAt). Returns the
   * updated Membership, or null when the member/membership does not
   * exist. State-transition validity is the service's job; this port
   * only persists.
   */
  updateMembership(
    communityId: string,
    memberId: string,
    patch: { state?: MembershipState; expiresAt?: Date | null }
  ): Promise<Membership | null>;

  /**
   * Counts EFFECTIVE administrators in the community: members whose
   * membership is active and unexpired at `now` and whose UNION of
   * role-assignment permissions covers EFFECTIVE_ADMIN_PERMISSIONS.
   * Used by the last-administrator guard inside management transactions.
   */
  countEffectiveAdministrators(communityId: string, now: Date): Promise<number>;

  /**
   * Counts DURABLE administrators in the community: members whose
   * membership is active with `expiresAt = null` (never expiring) and
   * whose UNION of role-assignment permissions covers
   * EFFECTIVE_ADMIN_PERMISSIONS. A durable administrator cannot lose
   * administrative authority through the passage of time; the
   * last-administrator guard requires at least one to survive every
   * supported mutation whenever one existed before it.
   */
  countDurableAdministrators(communityId: string): Promise<number>;

  /**
   * UNION of all permissions granted to the member by their
   * community-scoped role assignments (across every assigned role,
   * regardless of current membership state). Returns an empty array
   * for unknown members. Used for authority-boundary checks: an actor
   * may not control a member or role whose permissions exceed their
   * own.
   */
  getMemberPermissions(
    communityId: string,
    memberId: string
  ): Promise<string[]>;
}
