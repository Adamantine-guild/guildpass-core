import type { AuthorisationRepository } from "../authorisation/authorisation.repository.js";
import type { WalletRepository } from "../wallets/wallet.repository.js";
import type { MemberRepository } from "./member.repository.js";
import type { RoleRepository } from "./role.repository.js";

/**
 * Repositories bound to a single database transaction for community
 * administration mutations.
 *
 * Sensitive writes (membership transitions, role permission changes,
 * role deletion, assignment removal) run inside ONE Serializable
 * transaction that also takes a row lock on the Community, so:
 *
 * - the authorisation decision observes current persisted state;
 * - the last-administrator guard counts effective admins before and
 *   after the mutation on a consistent, serialised snapshot;
 * - concurrent administrative mutations on the same community cannot
 *   interleave.
 */
export interface AdministrationTransactionScope {
  authorisation: AuthorisationRepository;
  members: MemberRepository;
  roles: RoleRepository;
  /**
   * Transaction-scoped wallet identity repository. Member onboarding
   * resolves/creates the Wallet INSIDE the transaction, after
   * authorisation — an unauthorised or failed onboarding leaves no
   * Wallet row behind.
   */
  wallets: WalletRepository;
  /**
   * `SELECT ... FOR UPDATE` on the Community row. Serialises all
   * guarded administration mutations for this community.
   */
  lockCommunity(communityId: string): Promise<void>;
}

export interface AdministrationUnitOfWork {
  run<T>(
    work: (scope: AdministrationTransactionScope) => Promise<T>
  ): Promise<T>;
}
