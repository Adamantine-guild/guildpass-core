import { Prisma, PrismaClient } from "@prisma/client";
import type { Community } from "@guildpass/shared-types";
import type { AccessibleCommunityRepository } from "../../modules/communities/community-access.repository.js";
import type {
  CommunityCursor,
  CommunityPage
} from "../../modules/communities/types.js";
import { encodeCommunityCursor } from "../../modules/communities/pagination.js";

type CommunityRow = {
  id: string;
  name: string;
  slug: string;
  createdAt: Date;
  updatedAt: Date;
};

function toDomain(row: CommunityRow): Community {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  };
}

const ACTIVE_MEMBERSHIP_STATE = "active";

/**
 * Prisma/PostgreSQL implementation of authorised Community listing.
 *
 * Access scoping is part of the SQL query itself: a Community is
 * returned only when the wallet has a Member record in it with an
 * active, unexpired Membership AND at least one RoleAssignment whose
 * RoleDefinition explicitly persists the requested permission. There
 * is no per-community authorisation query and no in-memory filtering —
 * keyset pagination runs over the already-authorised dataset, so a
 * cursor can never leak or bypass scoping.
 */
export class PrismaAccessibleCommunityRepository
  implements AccessibleCommunityRepository
{
  constructor(
    private readonly prisma: PrismaClient | Prisma.TransactionClient
  ) {}

  async listAccessible(input: {
    walletId: string;
    permission: string;
    cursor: CommunityCursor | null;
    limit: number;
    now: Date;
  }): Promise<CommunityPage> {
    const cursorWhere = input.cursor
      ? {
          OR: [
            { createdAt: { gt: input.cursor.createdAt } },
            {
              createdAt: input.cursor.createdAt,
              id: { gt: input.cursor.id }
            }
          ]
        }
      : {};

    const rows = await this.prisma.community.findMany({
      where: {
        AND: [
          cursorWhere,
          {
            members: {
              some: {
                walletId: input.walletId,
                membership: {
                  is: {
                    state: ACTIVE_MEMBERSHIP_STATE,
                    OR: [
                      { expiresAt: null },
                      { expiresAt: { gt: input.now } }
                    ]
                  }
                },
                roleAssignments: {
                  some: {
                    roleDefinition: {
                      permissions: { has: input.permission }
                    }
                  }
                }
              }
            }
          }
        ]
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: input.limit + 1
    });

    const hasMore = rows.length > input.limit;
    const page = hasMore ? rows.slice(0, input.limit) : rows;
    const last = page[page.length - 1];

    return {
      items: page.map(toDomain),
      nextCursor:
        hasMore && last
          ? encodeCommunityCursor({ createdAt: last.createdAt, id: last.id })
          : null
    };
  }
}
