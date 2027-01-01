import type { CommunityPage } from "./types.js";
import type { CommunityCursor } from "./types.js";
import type { CommunityPermission } from "../authorisation/permissions.js";

/**
 * Persistence boundary for AUTHORISED Community listing.
 *
 * Unlike `CommunityRepository.list` (unrestricted, internal), this
 * contract returns only Communities the wallet may actually access:
 * an active, unexpired Membership AND at least one RoleAssignment whose
 * RoleDefinition explicitly persists `permission`. Filtering happens in
 * the database query — never by loading all Communities and filtering
 * in memory — and pagination is computed over the authorised dataset.
 */
export interface AccessibleCommunityRepository {
  listAccessible(input: {
    walletId: string;
    permission: CommunityPermission;
    cursor: CommunityCursor | null;
    limit: number;
    /** Evaluation instant for membership expiry. */
    now: Date;
  }): Promise<CommunityPage>;
}
