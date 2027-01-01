import { AppError } from "../../errors/app-error.js";
import type { AdministrationTransactionScope } from "./unit-of-work.js";

/**
 * Last-effective-administrator guard.
 *
 * Runs INSIDE a management transaction after `scope.lockCommunity`
 * has serialised administrative mutations for the community:
 *
 *   1. count effective administrators BEFORE the mutation;
 *   2. perform the mutation;
 *   3. count effective administrators AFTER the mutation;
 *   4. reject (rolling back the whole transaction) iff the count
 *      transitions from ≥1 to 0.
 *
 * Communities already violating the invariant (count = 0 before the
 * operation) are not made worse by unrelated operations and are NOT
 * silently repaired — recovery requires an authorised flow or
 * operator intervention (see docs/community-api.md).
 */
export async function withAdministratorGuard<T>(
  scope: AdministrationTransactionScope,
  communityId: string,
  now: Date,
  work: () => Promise<T>
): Promise<T> {
  await scope.lockCommunity(communityId);
  const before = await scope.members.countEffectiveAdministrators(
    communityId,
    now
  );
  const result = await work();
  const after = await scope.members.countEffectiveAdministrators(
    communityId,
    now
  );
  if (before > 0 && after === 0) {
    throw new AppError(
      "CONFLICT",
      "This operation would leave the community without an effective administrator."
    );
  }
  return result;
}
