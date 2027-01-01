import { Prisma, PrismaClient } from "@prisma/client";
import type {
  AdministrationTransactionScope,
  AdministrationUnitOfWork
} from "../../modules/administration/unit-of-work.js";
import { PrismaAuthorisationRepository } from "./authorisation.repository.js";
import { PrismaMemberRepository } from "./member.repository.js";
import { PrismaRoleRepository } from "./role.repository.js";

const MAX_SERIALIZATION_ATTEMPTS = 3;

function isSerializationFailure(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2034"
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
              lockCommunity: async (communityId: string) => {
                await tx.$queryRaw`
                  SELECT id FROM "Community" WHERE id = ${communityId} FOR UPDATE
                `;
              }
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
