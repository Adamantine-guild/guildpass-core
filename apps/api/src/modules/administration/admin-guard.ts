import { AppError } from "../../errors/app-error.js";
import type { AdministrationTransactionScope } from "./unit-of-work.js";

/**
 * Administrator-availability guard.
 *
 * Runs INSIDE a management transaction after `scope.lockCommunity`
 * has serialised administrative mutations for the community:
 *
 *   1. count administrators BEFORE the mutation;
 *   2. perform the mutation;
 *   3. count administrators AFTER the mutation;
 *   4. reject (rolling back the whole transaction) when the mutation
 *      would violate either invariant below.
 *
 * Two administrator classes are tracked (see docs/community-api.md):
 *
 * - EFFECTIVE administrator: active Membership, unexpired at `now`,
 *   union of role permissions covers EFFECTIVE_ADMIN_PERMISSIONS.
 * - DURABLE administrator: same, but with `expiresAt = null` — the
 *   membership can never expire, so administrative authority cannot be
 *   lost through the passage of time.
 *
 * Invariants enforced (only when they held BEFORE the mutation —
 * legacy communities that already violate them are not made worse and
 * are NOT silently repaired):
 *
 * - If ≥1 durable administrator existed before, ≥1 must remain after.
 *   This rejects suspending/revoking the final durable admin, assigning
 *   it a future or past expiry, stripping its qualifying permissions,
 *   removing its assignments or deleting a required role — even when
 *   temporary (expiring) administrators remain.
 * - If no durable administrator existed but ≥1 effective administrator
 *   did, ≥1 effective administrator must remain after.
 */
export async function withAdministratorGuard<T>(
  scope: AdministrationTransactionScope,
  communityId: string,
  now: Date,
  work: () => Promise<T>
): Promise<T> {
  await scope.lockCommunity(communityId);
  const beforeDurable = await scope.members.countDurableAdministrators(
    communityId
  );
  const beforeEffective = await scope.members.countEffectiveAdministrators(
    communityId,
    now
  );
  const result = await work();
  const afterDurable = await scope.members.countDurableAdministrators(
    communityId
  );
  const afterEffective = await scope.members.countEffectiveAdministrators(
    communityId,
    now
  );

  const losesDurable = beforeDurable > 0 && afterDurable === 0;
  const losesEffective =
    beforeDurable === 0 && beforeEffective > 0 && afterEffective === 0;
  if (losesDurable || losesEffective) {
    throw new AppError(
      "CONFLICT",
      "This operation would leave the community without an administrator."
    );
  }
  return result;
}
