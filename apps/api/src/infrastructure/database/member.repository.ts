import { Prisma, PrismaClient } from "@prisma/client";
import { AppError } from "../../errors/app-error.js";
import { EFFECTIVE_ADMIN_PERMISSIONS } from "../../modules/authorisation/permissions.js";
import type { MemberRepository } from "../../modules/administration/member.repository.js";
import type {
  AdminCursor,
  MemberPage,
  MemberView,
  Membership,
  MembershipState
} from "../../modules/administration/types.js";
import { encodeCommunityCursor } from "../../modules/communities/pagination.js";

const ACTIVE_MEMBERSHIP_STATE = "active";

type MemberRow = {
  id: string;
  communityId: string;
  walletId: string;
  createdAt: Date;
  updatedAt: Date;
  wallet: { id: string; address: string; network: string };
  membership: {
    id: string;
    memberId: string;
    state: string;
    expiresAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
  } | null;
  roleAssignments: { roleDefinition: { id: string; name: string } }[];
};

const MEMBER_INCLUDE = {
  wallet: { select: { id: true, address: true, network: true } },
  membership: true,
  roleAssignments: {
    select: { roleDefinition: { select: { id: true, name: true } } }
  }
} satisfies Prisma.MemberInclude;

function toMembership(row: MemberRow["membership"]): Membership | null {
  if (!row) return null;
  return {
    id: row.id,
    memberId: row.memberId,
    state: row.state as MembershipState,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  };
}

function toMemberView(row: MemberRow): MemberView {
  return {
    id: row.id,
    communityId: row.communityId,
    walletId: row.walletId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    wallet: row.wallet,
    membership: toMembership(row.membership),
    roles: row.roleAssignments.map((a) => a.roleDefinition)
  };
}

function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  );
}

/**
 * Prisma/PostgreSQL implementation of `MemberRepository`.
 *
 * - Member uniqueness is the `(communityId, walletId)` composite
 *   constraint; P2002 maps to CONFLICT — no check-then-create races.
 * - Member+Membership creation is nested inside the caller's
 *   transaction (community onboarding runs atomically).
 * - `countEffectiveAdministrators` unions each active member's role
 *   permissions in application code (union-across-roles cannot be
 *   expressed as a single Prisma filter); bounded per community.
 */
export class PrismaMemberRepository implements MemberRepository {
  constructor(
    private readonly prisma: PrismaClient | Prisma.TransactionClient
  ) {}

  async createWithMembership(input: {
    communityId: string;
    walletId: string;
    expiresAt?: Date | null;
  }): Promise<MemberView> {
    try {
      const row = await this.prisma.member.create({
        data: {
          communityId: input.communityId,
          walletId: input.walletId,
          membership: {
            create: {
              state: ACTIVE_MEMBERSHIP_STATE,
              expiresAt: input.expiresAt ?? null
            }
          }
        },
        include: MEMBER_INCLUDE
      });
      return toMemberView(row);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AppError(
          "CONFLICT",
          "This wallet is already a member of the community."
        );
      }
      throw error;
    }
  }

  async findById(
    communityId: string,
    memberId: string
  ): Promise<MemberView | null> {
    const row = await this.prisma.member.findFirst({
      where: { id: memberId, communityId },
      include: MEMBER_INCLUDE
    });
    return row ? toMemberView(row) : null;
  }

  async list(
    communityId: string,
    query: { cursor: AdminCursor | null; limit: number }
  ): Promise<MemberPage> {
    const rows = await this.prisma.member.findMany({
      where: {
        communityId,
        ...(query.cursor
          ? {
              OR: [
                { createdAt: { gt: query.cursor.createdAt } },
                {
                  createdAt: query.cursor.createdAt,
                  id: { gt: query.cursor.id }
                }
              ]
            }
          : {})
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: query.limit + 1,
      include: MEMBER_INCLUDE
    });

    const hasMore = rows.length > query.limit;
    const page = hasMore ? rows.slice(0, query.limit) : rows;
    const last = page[page.length - 1];
    return {
      items: page.map(toMemberView),
      nextCursor:
        hasMore && last
          ? encodeCommunityCursor({
              createdAt: last.createdAt,
              id: last.id
            })
          : null
    };
  }

  async updateMembership(
    communityId: string,
    memberId: string,
    patch: { state?: MembershipState; expiresAt?: Date | null }
  ): Promise<Membership | null> {
    const member = await this.prisma.member.findFirst({
      where: { id: memberId, communityId },
      select: { id: true }
    });
    if (!member) {
      return null;
    }
    try {
      const row = await this.prisma.membership.update({
        where: { memberId: member.id },
        data: {
          ...(patch.state !== undefined ? { state: patch.state } : {}),
          ...(patch.expiresAt !== undefined
            ? { expiresAt: patch.expiresAt }
            : {})
        }
      });
      return {
        id: row.id,
        memberId: row.memberId,
        state: row.state as MembershipState,
        expiresAt: row.expiresAt,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt
      };
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2025"
      ) {
        return null;
      }
      throw error;
    }
  }

  async countEffectiveAdministrators(
    communityId: string,
    now: Date
  ): Promise<number> {
    const rows = await this.prisma.member.findMany({
      where: {
        communityId,
        membership: {
          is: {
            state: ACTIVE_MEMBERSHIP_STATE,
            OR: [{ expiresAt: null }, { expiresAt: { gt: now } }]
          }
        }
      },
      select: {
        roleAssignments: {
          select: { roleDefinition: { select: { permissions: true } } }
        }
      }
    });

    const required = new Set<string>(EFFECTIVE_ADMIN_PERMISSIONS);
    let count = 0;
    for (const row of rows) {
      if (coversRequired(row.roleAssignments, required)) count += 1;
    }
    return count;
  }

  async countDurableAdministrators(communityId: string): Promise<number> {
    const rows = await this.prisma.member.findMany({
      where: {
        communityId,
        membership: {
          is: { state: ACTIVE_MEMBERSHIP_STATE, expiresAt: null }
        }
      },
      select: {
        roleAssignments: {
          select: { roleDefinition: { select: { permissions: true } } }
        }
      }
    });

    const required = new Set<string>(EFFECTIVE_ADMIN_PERMISSIONS);
    let count = 0;
    for (const row of rows) {
      if (coversRequired(row.roleAssignments, required)) count += 1;
    }
    return count;
  }

  async getMemberPermissions(
    communityId: string,
    memberId: string
  ): Promise<string[]> {
    const row = await this.prisma.member.findFirst({
      where: { id: memberId, communityId },
      select: {
        roleAssignments: {
          select: { roleDefinition: { select: { permissions: true } } }
        }
      }
    });
    if (!row) {
      return [];
    }
    const granted = new Set<string>();
    for (const assignment of row.roleAssignments) {
      for (const permission of assignment.roleDefinition.permissions) {
        granted.add(permission);
      }
    }
    return [...granted];
  }
}

function coversRequired(
  roleAssignments: { roleDefinition: { permissions: string[] } }[],
  required: ReadonlySet<string>
): boolean {
  const granted = new Set<string>();
  for (const assignment of roleAssignments) {
    for (const permission of assignment.roleDefinition.permissions) {
      granted.add(permission);
    }
  }
  for (const permission of required) {
    if (!granted.has(permission)) {
      return false;
    }
  }
  return true;
}
