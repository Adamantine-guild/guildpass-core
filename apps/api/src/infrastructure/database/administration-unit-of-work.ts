import { Prisma, PrismaClient } from "@prisma/client";
import { AppError } from "../../errors/app-error.js";
import type {
  AdministrationTransactionScope,
  AdministrationUnitOfWork
} from "../../modules/administration/unit-of-work.js";
import { PrismaAuthorisationRepository } from "./authorisation.repository.js";
import { PrismaMemberRepository } from "./member.repository.js";
import { PrismaRoleRepository } from "./role.repository.js";
import { PrismaWalletRepository } from "./wallet.repository.js";

const MAX_SERIALIZATION_ATTEMPTS = 8;
// Interactive transactions over remote/pooled PostgreSQL can exceed
// Prisma's 5s default when a Serializable tx waits on the community
// row lock; give the callback generous bounds instead of surfacing
// P2028 mid-mutation.
const TX_MAX_WAIT_MS = 15_000;
const TX_TIMEOUT_MS = 30_000;

// Jittered backoff between serialization retries: immediate retries
// tend to collide with the same concurrent transactions under SSI.
function serializationRetryDelayMs(attempt: number): number {
  const base = 25 * attempt;
  return base + Math.floor(Math.random() * base);
}

function isRetryableTransactionError(error: unknown): boolean {
  // P2034: serialization failure / deadlock. P2028: the interactive
  // transaction timed out or was closed — the callback's writes were
  // rolled back, so retrying on a fresh snapshot is safe.
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    (error.code === "P2034" || error.code === "P2028")
  );
}

/**
 * Prisma/PostgreSQL implementation of the administration unit of work.
 *
 * Every callback runs inside ONE interactive transaction at
 * Serializable isolation. Guarded mutations additionally take a
 * `SELECT ... FOR UPDATE` row lock on the Community, which serialises
 * all administrative writes for that community — combined with the
 * before/after effective-administrator count this makes the
 * last-administrator invariant hold under concurrency: two admins
 * cannot simultaneously strip each other's final qualifying
 * permissions, because their transactions cannot overlap.
 *
 * Serialization failures (P2034) are retried a bounded number of
 * times; persistent contention surfaces as an error.
 */
export class PrismaAdministrationUnitOfWork
  implements AdministrationUnitOfWork
{
  constructor(private readonly prisma: PrismaClient) {}

  async run<T>(
    work: (scope: AdministrationTransactionScope) => Promise<T>
  ): Promise<T> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= MAX_SERIALIZATION_ATTEMPTS; attempt++) {
      try {
        return await this.prisma.$transaction(
          async (tx) =>
            work({
              authorisation: new PrismaAuthorisationRepository(tx),
              members: new PrismaMemberRepository(tx),
              roles: new PrismaRoleRepository(tx),
              wallets: new PrismaWalletRepository(tx),
              lockCommunity: async (communityId: string) => {
                await tx.$queryRaw`
                  SELECT id FROM "Community" WHERE id = ${communityId} FOR UPDATE
                `;
              }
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
