import { PrismaClient } from "@prisma/client";
import type { AuthChallengeRepository } from "../../modules/auth/challenge.repository.js";
import type { AuthChallengeRecord } from "../../modules/auth/types.js";

type ChallengeRow = {
  id: string;
  accountAddress: string;
  homeDomain: string;
  nonce: string;
  network: string;
  expiresAt: Date;
  consumedAt: Date | null;
  createdAt: Date;
};

function toDomain(row: ChallengeRow): AuthChallengeRecord {
  return { ...row };
}

/**
 * Prisma/PostgreSQL implementation of `AuthChallengeRepository`.
 *
 * `consume` is a single conditional UPDATE — atomic at the database
 * level, so concurrent consumption attempts across any number of API
 * instances cannot both succeed. Expired challenges fail the same
 * predicate and therefore cannot be consumed.
 */
export class PrismaAuthChallengeRepository implements AuthChallengeRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async create(record: {
    accountAddress: string;
    homeDomain: string;
    nonce: string;
    network: string;
    expiresAt: Date;
  }): Promise<AuthChallengeRecord> {
    const row = await this.prisma.authChallenge.create({ data: record });
    return toDomain(row);
  }

  async findByNonce(nonce: string, network: string): Promise<AuthChallengeRecord | null> {
    const row = await this.prisma.authChallenge.findFirst({
      where: { nonce, network }
    });
    return row ? toDomain(row) : null;
  }

  async consume(id: string, now: Date = new Date()): Promise<boolean> {
    const result = await this.prisma.authChallenge.updateMany({
      where: {
        id,
        consumedAt: null,
        expiresAt: { gt: now }
      },
      data: { consumedAt: now }
    });
    return result.count === 1;
  }
}
