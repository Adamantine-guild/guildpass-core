import { PrismaClient } from "@prisma/client";
import type {
  PassTransactionScope,
  PassUnitOfWork
} from "../../modules/passes/unit-of-work.js";
import { PrismaAuthorisationRepository } from "./authorisation.repository.js";
import { PrismaMemberRepository } from "./member.repository.js";
import { PrismaPassDefinitionRepository } from "./pass-definition.repository.js";
import { PrismaPassRepository } from "./pass.repository.js";
import { runSerializableTransaction } from "./serializable-transaction.js";

/**
 * Prisma/PostgreSQL implementation of the Pass unit of work.
 *
 * Every callback runs inside ONE interactive transaction at
 * Serializable isolation (shared retry/bounds helper). Guarded
 * mutations take a `SELECT ... FOR UPDATE` row lock on the Community
 * BEFORE security-sensitive reads, which serialises all Pass
 * administration for that community: concurrent issuance, state
 * changes, definition updates and membership mutations cannot
 * interleave, and the live-duplicate / eligibility checks always
 * observe committed state.
 */
export class PrismaPassUnitOfWork implements PassUnitOfWork {
  constructor(private readonly prisma: PrismaClient) {}

  async run<T>(
    work: (scope: PassTransactionScope) => Promise<T>
  ): Promise<T> {
    return runSerializableTransaction(this.prisma, async (tx) =>
      work({
        authorisation: new PrismaAuthorisationRepository(tx),
        members: new PrismaMemberRepository(tx),
        passDefinitions: new PrismaPassDefinitionRepository(tx),
        passes: new PrismaPassRepository(tx),
        lockCommunity: async (communityId: string) => {
          await tx.$queryRaw`
            SELECT id FROM "Community" WHERE id = ${communityId} FOR UPDATE
          `;
        }
      })
    );
  }
}
