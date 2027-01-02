import { PrismaClient } from "@prisma/client";
import type {
  AdministrationTransactionScope,
  AdministrationUnitOfWork
} from "../../modules/administration/unit-of-work.js";
import { PrismaAuthorisationRepository } from "./authorisation.repository.js";
import { PrismaMemberRepository } from "./member.repository.js";
import { PrismaRoleRepository } from "./role.repository.js";
import { PrismaWalletRepository } from "./wallet.repository.js";
import { runSerializableTransaction } from "./serializable-transaction.js";

/**
 * Prisma/PostgreSQL implementation of the administration unit of work.
 *
 * Every callback runs inside ONE interactive transaction at
 * Serializable isolation. Guarded mutations additionally take a
 * `SELECT ... FOR UPDATE` row lock on the Community, which serialises
 * all administrative writes for that community — combined with the
 * before/after administrator count this makes the
 * last-administrator invariant hold under concurrency: two admins
 * cannot simultaneously strip each other's final qualifying
 * permissions, because their transactions cannot overlap.
 *
 * Serialization failures are retried with bounded jittered backoff
 * (see serializable-transaction.ts); persistent contention surfaces
 * as a retryable CONFLICT.
 */
export class PrismaAdministrationUnitOfWork
  implements AdministrationUnitOfWork
{
  constructor(private readonly prisma: PrismaClient) {}

  async run<T>(
    work: (scope: AdministrationTransactionScope) => Promise<T>
  ): Promise<T> {
    return runSerializableTransaction(this.prisma, async (tx) =>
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
      })
    );
  }
}
