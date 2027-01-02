import { Prisma, PrismaClient } from "@prisma/client";
import { AppError } from "../../errors/app-error.js";
import type {
  CommunityTransactionScope,
  CommunityUnitOfWork
} from "../../modules/communities/community-unit-of-work.js";
import { PrismaAuthorisationRepository } from "./authorisation.repository.js";
import { PrismaCommunityRepository } from "./community.repository.js";

const MAX_SERIALIZATION_ATTEMPTS = 8;
// See administration-unit-of-work.ts: remote/pooled PostgreSQL can
// exceed Prisma's 5s default interactive-transaction timeout.
const TX_MAX_WAIT_MS = 15_000;
const TX_TIMEOUT_MS = 30_000;

// Jittered backoff between serialization retries: immediate retries
// tend to collide with the same concurrent transactions under SSI.
function serializationRetryDelayMs(attempt: number): number {
  const base = 25 * attempt;
  return base + Math.floor(Math.random() * base);
}

function isRetryableTransactionError(error: unknown): boolean {
  // P2034: serialization failure / deadlock. P2028: transaction
  // timeout/closure — writes rolled back, retry is safe.
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    (error.code === "P2034" || error.code === "P2028")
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
          {
            isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
            maxWait: TX_MAX_WAIT_MS,
            timeout: TX_TIMEOUT_MS
          }
        );
      } catch (error) {
        lastError = error;
        if (!isRetryableTransactionError(error)) {
          throw error;
        }
        if (attempt === MAX_SERIALIZATION_ATTEMPTS) {
          // Bounded retries exhausted: surface a retryable conflict
          // rather than a raw driver error.
          throw new AppError(
            "CONFLICT",
            "The operation conflicted with concurrent modifications. Please retry."
          );
        }
        await new Promise((resolve) =>
          setTimeout(resolve, serializationRetryDelayMs(attempt))
        );
      }
    }
    throw lastError;
  }
}
