import { Prisma, PrismaClient } from "@prisma/client";
import { AppError } from "../../errors/app-error.js";

const MAX_SERIALIZATION_ATTEMPTS = 8;
// Interactive transactions over remote/pooled PostgreSQL can exceed
// Prisma's 5s default when a Serializable tx waits on a row lock;
// give the callback generous bounds instead of surfacing P2028
// mid-mutation.
const TX_MAX_WAIT_MS = 15_000;
const TX_TIMEOUT_MS = 30_000;

function isRetryableTransactionError(error: unknown): boolean {
  // P2034: serialization failure / deadlock. P2028: the interactive
  // transaction timed out or was closed — the callback's writes were
  // rolled back, so retrying on a fresh snapshot is safe.
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    (error.code === "P2034" || error.code === "P2028")
  );
}

// Jittered backoff between serialization retries: immediate retries
// tend to collide with the same concurrent transactions under SSI.
function serializationRetryDelayMs(attempt: number): number {
  const base = 25 * attempt;
  return base + Math.floor(Math.random() * base);
}

/**
 * Runs `work` inside ONE interactive PostgreSQL transaction at
 * Serializable isolation with bounded retries.
 *
 * Shared by every unit of work (community, administration, passes):
 * P2034/P2028 failures retry up to MAX_SERIALIZATION_ATTEMPTS with
 * jittered backoff — each attempt re-runs the whole callback on a
 * fresh snapshot, so security checks are always re-evaluated. When
 * retries are exhausted the caller receives a retryable 409 CONFLICT
 * rather than a raw driver error.
 */
export async function runSerializableTransaction<T>(
  prisma: PrismaClient,
  work: (tx: Prisma.TransactionClient) => Promise<T>
): Promise<T> {
  for (let attempt = 1; attempt <= MAX_SERIALIZATION_ATTEMPTS; attempt++) {
    try {
      return await prisma.$transaction(work, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        maxWait: TX_MAX_WAIT_MS,
        timeout: TX_TIMEOUT_MS
      });
    } catch (error) {
      if (!isRetryableTransactionError(error)) {
        throw error;
      }
      if (attempt === MAX_SERIALIZATION_ATTEMPTS) {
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
  // Unreachable: the loop either returns or throws.
  throw new AppError("INTERNAL_ERROR", "Transaction retries exhausted.");
}
