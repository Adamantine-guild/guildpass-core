import type { AdminCursor, PassRecordPage, PassState, PassWithHolder } from "./types.js";
import type { Pass } from "./types.js";

/**
 * Persistence boundary for issued Passes. Framework- and Prisma-free;
 * all queries are community-scoped (or holder-scoped for self-service).
 */
export interface PassRepository {
  create(input: {
    communityId: string;
    passDefinitionId: string;
    memberId: string;
    issuedByMemberId: string;
    state: PassState;
    issuedAt: Date;
    validFrom: Date;
    expiresAt: Date | null;
    revokedAt: Date | null;
  }): Promise<Pass>;

  /** Pass + holder membership context, or null. Community-scoped. */
  findById(
    communityId: string,
    passId: string
  ): Promise<PassWithHolder | null>;

  list(
    communityId: string,
    query: {
      cursor: AdminCursor | null;
      limit: number;
      memberId?: string;
      passDefinitionId?: string;
      state?: PassState;
    }
  ): Promise<PassRecordPage>;

  /**
   * Holder self-service listing: every Pass held by Members whose
   * walletId matches, across all communities. No community permission
   * is implied — this returns only the caller's own credentials.
   */
  listByWallet(
    walletId: string,
    query: { cursor: AdminCursor | null; limit: number }
  ): Promise<PassRecordPage>;

  /**
   * Returns a Pass that would BLOCK a new issuance for the same
   * (member, definition): any non-revoked Pass whose expiresAt is null
   * or still in the future at `now`. Suspended and scheduled (future
   * validFrom) credentials block; expired credentials do not, allowing
   * renewal via a fresh Pass. Concurrency safety comes from the
   * caller's community row lock inside the Serializable transaction —
   * this is a transactional check, not a standalone guard.
   */
  findLiveDuplicate(
    communityId: string,
    memberId: string,
    passDefinitionId: string,
    now: Date
  ): Promise<Pass | null>;

  /**
   * Applies a lifecycle state patch. `revokedAt` is set by the caller
   * when transitioning to `revoked`. Returns the updated Pass with
   * holder context, or null when the Pass does not exist.
   */
  updateState(
    communityId: string,
    passId: string,
    patch: { state: PassState; revokedAt?: Date | null }
  ): Promise<PassWithHolder | null>;
}
