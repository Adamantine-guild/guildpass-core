import type { AuthorisationRepository } from "../authorisation/authorisation.repository.js";
import type { CommunityRepository } from "./community.repository.js";

/**
 * Repositories bound to a single database transaction.
 *
 * Used for operations where an authorisation decision and a mutation
 * must be atomic — e.g. PATCH /v1/communities/:id, where a concurrent
 * membership suspension or permission revocation must not slip between
 * the check and the write. Implementations run the callback inside one
 * Serializable transaction so the decision and the update observe a
 * consistent snapshot; serialization failures are retried.
 */
export interface CommunityTransactionScope {
  authorisation: AuthorisationRepository;
  communities: CommunityRepository;
}

export interface CommunityUnitOfWork {
  run<T>(work: (scope: CommunityTransactionScope) => Promise<T>): Promise<T>;
}
