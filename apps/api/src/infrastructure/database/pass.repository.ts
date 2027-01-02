import { Prisma, PrismaClient } from "@prisma/client";
import { AppError } from "../../errors/app-error.js";
import type { PassRepository } from "../../modules/passes/pass.repository.js";
import type {
  AdminCursor,
  Pass,
  PassRecordPage,
  PassState,
  PassWithHolder
} from "../../modules/passes/types.js";
import { encodeCommunityCursor } from "../../modules/communities/pagination.js";

type PassScalars = {
  id: string;
  communityId: string;
  passDefinitionId: string;
  memberId: string;
  issuedByMemberId: string;
  state: string;
  issuedAt: Date;
  validFrom: Date;
  expiresAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

type PassRow = PassScalars & {
  member: {
    membership: { state: string; expiresAt: Date | null } | null;
  };
};

const PASS_INCLUDE = {
  member: {
    select: {
      membership: { select: { state: true, expiresAt: true } }
    }
  }
} satisfies Prisma.PassInclude;

function toPass(row: PassScalars): Pass {
  return {
    id: row.id,
    communityId: row.communityId,
    passDefinitionId: row.passDefinitionId,
    memberId: row.memberId,
    issuedByMemberId: row.issuedByMemberId,
    state: row.state as PassState,
    issuedAt: row.issuedAt,
    validFrom: row.validFrom,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  };
}

function toPassWithHolder(row: PassRow): PassWithHolder {
  return {
    ...toPass(row),
    holderMembership: row.member.membership
  };
}

function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  );
}

function isForeignKeyViolation(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2003"
  );
}

function keysetWhere(cursor: AdminCursor | null) {
  return cursor
    ? {
        OR: [
          { createdAt: { gt: cursor.createdAt } },
          { createdAt: cursor.createdAt, id: { gt: cursor.id } }
        ]
      }
    : {};
}

function toRecordPage(
  rows: PassRow[],
  limit: number
): PassRecordPage {
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  return {
    items: page.map(toPassWithHolder),
    nextCursor:
      hasMore && last
        ? encodeCommunityCursor({ createdAt: last.createdAt, id: last.id })
        : null
  };
}

/**
 * Prisma/PostgreSQL implementation of `PassRepository`.
 *
 * - Every community-scoped query filters by communityId; the compound
 *   foreign keys make cross-community member/definition references
 *   impossible at the database level (P2003 maps to NOT_FOUND as a
 *   defensive fallback).
 * - `findLiveDuplicate` is a transactional check executed under the
 *   caller's Community row lock — never a standalone guard.
 * - There is intentionally no delete method: issued credentials are
 *   retained; revocation is terminal.
 */
export class PrismaPassRepository implements PassRepository {
  constructor(
    private readonly prisma: PrismaClient | Prisma.TransactionClient
  ) {}

  async create(input: {
    communityId: string;
    passDefinitionId: string;
    memberId: string;
    issuedByMemberId: string;
    state: PassState;
    issuedAt: Date;
    validFrom: Date;
    expiresAt: Date | null;
    revokedAt: Date | null;
  }): Promise<Pass> {
    try {
      const row = await this.prisma.pass.create({
        data: {
          communityId: input.communityId,
          passDefinitionId: input.passDefinitionId,
          memberId: input.memberId,
          issuedByMemberId: input.issuedByMemberId,
          state: input.state,
          issuedAt: input.issuedAt,
          validFrom: input.validFrom,
          expiresAt: input.expiresAt,
          revokedAt: input.revokedAt
        }
      });
      return toPass(row);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AppError("CONFLICT", "This pass already exists.");
      }
      if (isForeignKeyViolation(error)) {
        throw new AppError(
          "RESOURCE_NOT_FOUND",
          "Member or pass definition not found."
        );
      }
      throw error;
    }
  }

  async findById(
    communityId: string,
    passId: string
  ): Promise<PassWithHolder | null> {
    const row = await this.prisma.pass.findFirst({
      where: { id: passId, communityId },
      include: PASS_INCLUDE
    });
    return row ? toPassWithHolder(row) : null;
  }

  async list(
    communityId: string,
    query: {
      cursor: AdminCursor | null;
      limit: number;
      memberId?: string;
      passDefinitionId?: string;
      state?: PassState;
    }
  ): Promise<PassRecordPage> {
    const rows = await this.prisma.pass.findMany({
      where: {
        communityId,
        ...(query.memberId ? { memberId: query.memberId } : {}),
        ...(query.passDefinitionId
          ? { passDefinitionId: query.passDefinitionId }
          : {}),
        ...(query.state ? { state: query.state } : {}),
        ...keysetWhere(query.cursor)
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: query.limit + 1,
      include: PASS_INCLUDE
    });
    return toRecordPage(rows, query.limit);
  }

  async listByWallet(
    walletId: string,
    query: { cursor: AdminCursor | null; limit: number }
  ): Promise<PassRecordPage> {
    const rows = await this.prisma.pass.findMany({
      where: {
        member: { walletId },
        ...keysetWhere(query.cursor)
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: query.limit + 1,
      include: PASS_INCLUDE
    });
    return toRecordPage(rows, query.limit);
  }

  async findLiveDuplicate(
    communityId: string,
    memberId: string,
    passDefinitionId: string,
    now: Date
  ): Promise<Pass | null> {
    const row = await this.prisma.pass.findFirst({
      where: {
        communityId,
        memberId,
        passDefinitionId,
        state: { not: "revoked" },
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }]
      },
      orderBy: [{ createdAt: "desc" }]
    });
    return row ? toPass(row) : null;
  }

  async updateState(
    communityId: string,
    passId: string,
    patch: { state: PassState; revokedAt?: Date | null }
  ): Promise<PassWithHolder | null> {
    const existing = await this.prisma.pass.findFirst({
      where: { id: passId, communityId },
      select: { id: true }
    });
    if (!existing) {
      return null;
    }
    const row = await this.prisma.pass.update({
      where: { id: existing.id },
      data: {
        state: patch.state,
        ...(patch.revokedAt !== undefined
          ? { revokedAt: patch.revokedAt }
          : {})
      },
      include: PASS_INCLUDE
    });
    return toPassWithHolder(row);
  }
}
