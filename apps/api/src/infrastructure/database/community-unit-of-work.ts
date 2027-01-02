import { PrismaClient } from "@prisma/client";
import type {
  CommunityTransactionScope,
  CommunityUnitOfWork
} from "../../modules/communities/community-unit-of-work.js";
import { PrismaAuthorisationRepository } from "./authorisation.repository.js";
import { PrismaCommunityRepository } from "./community.repository.js";
import { runSerializableTransaction } from "./serializable-transaction.js";

/**
 * Prisma/PostgreSQL implementation of the Community unit of work.
 *
 * Runs the callback inside ONE interactive transaction at Serializable
 * isolation. This is the TOCTOU guard for authorised mutations: the
 * authorisation read and the community update observe the same
 * consistent snapshot, so a concurrent membership suspension or
 * permission revocation either (a) commits before the snapshot — the
 * decision sees it and denies — or (b) conflicts with the transaction,
 * which is retried on a fresh snapshot. There is no window in which a
 * revoked permission can silently authorise a write.
 *
 * Serialization failures are retried with bounded jittered backoff
 * (see serializable-transaction.ts); persistent contention surfaces
 * as a retryable CONFLICT.
 */
export class PrismaCommunityUnitOfWork implements CommunityUnitOfWork {
  constructor(private readonly prisma: PrismaClient) {}

  async run<T>(work: (scope: CommunityTransactionScope) => Promise<T>): Promise<T> {
    return runSerializableTransaction(this.prisma, async (tx) =>
      work({
        authorisation: new PrismaAuthorisationRepository(tx),
        communities: new PrismaCommunityRepository(tx)
      })
    );
  }
}
