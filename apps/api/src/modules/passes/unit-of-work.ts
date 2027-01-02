import type { AuthorisationRepository } from "../authorisation/authorisation.repository.js";
import type { MemberRepository } from "../administration/member.repository.js";
import type { PassDefinitionRepository } from "./pass-definition.repository.js";
import type { PassRepository } from "./pass.repository.js";

/**
 * Repositories bound to a single database transaction for Pass
 * mutations. Same isolation model as the administration unit of work:
 * ONE Serializable transaction per mutation with a Community row lock
 * acquired before security-sensitive reads, so authorisation,
 * eligibility and duplicate-issuance checks all observe the same
 * serialised snapshot and P2034 retries re-evaluate everything.
 */
export interface PassTransactionScope {
  authorisation: AuthorisationRepository;
  /** Member + membership lookups for issuance eligibility. */
  members: MemberRepository;
  passDefinitions: PassDefinitionRepository;
  passes: PassRepository;
  /** `SELECT ... FOR UPDATE` on the Community row. */
  lockCommunity(communityId: string): Promise<void>;
}

export interface PassUnitOfWork {
  run<T>(work: (scope: PassTransactionScope) => Promise<T>): Promise<T>;
}
