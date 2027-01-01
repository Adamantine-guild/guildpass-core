import { Prisma, PrismaClient } from "@prisma/client";
import type {
  CommunityTransactionScope,
  CommunityUnitOfWork
} from "../../modules/communities/community-unit-of-work.js";
import { PrismaAuthorisationRepository } from "./authorisation.repository.js";
import { PrismaCommunityRepository } from "./community.repository.js";

const MAX_SERIALIZATION_ATTEMPTS = 3;

function isSerializationFailure(error: unknown): boolean {
  // Prisma surfaces Postgres serialization failures / deadlocks as P2034.
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2034"
  );
}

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
 * Serialization failures (P2034) are retried a bounded number of times;
 * persistent contention surfaces as an error rather than hanging.
 */
export class PrismaCommunityUnitOfWork implements CommunityUnitOfWork {
  constructor(private readonly prisma: PrismaClient) {}

  async run<T>(work: (scope: CommunityTransactionScope) => Promise<T>): Promise<T> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= MAX_SERIALIZATION_ATTEMPTS; attempt++) {
      try {
        return await this.prisma.$transaction(
          async (tx) =>
            work({
              authorisation: new PrismaAuthorisationRepository(tx),
              communities: new PrismaCommunityRepository(tx)
            }),
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }
        );
      } catch (error) {
        lastError = error;
        if (!isSerializationFailure(error) || attempt === MAX_SERIALIZATION_ATTEMPTS) {
          throw error;
        }
      }
    }
    throw lastError;
  }
}
