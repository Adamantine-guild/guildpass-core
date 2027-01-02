import { Prisma, PrismaClient } from "@prisma/client";
import { AppError } from "../../errors/app-error.js";
import type { PassDefinitionRepository } from "../../modules/passes/pass-definition.repository.js";
import type {
  AdminCursor,
  PassDefinition,
  PassDefinitionPage,
  PassDefinitionState
} from "../../modules/passes/types.js";
import { encodeCommunityCursor } from "../../modules/communities/pagination.js";

type DefinitionRow = {
  id: string;
  communityId: string;
  name: string;
  description: string | null;
  state: string;
  defaultValiditySeconds: number | null;
  createdAt: Date;
  updatedAt: Date;
};

function toDefinition(row: DefinitionRow): PassDefinition {
  return {
    id: row.id,
    communityId: row.communityId,
    name: row.name,
    description: row.description,
    state: row.state as PassDefinitionState,
    defaultValiditySeconds: row.defaultValiditySeconds,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  };
}

function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  );
}

/**
 * Prisma/PostgreSQL implementation of `PassDefinitionRepository`.
 *
 * - Names are unique per community (`@@unique([communityId,name])`);
 *   P2002 maps to CONFLICT.
 * - Every lookup is scoped by communityId.
 */
export class PrismaPassDefinitionRepository
  implements PassDefinitionRepository
{
  constructor(
    private readonly prisma: PrismaClient | Prisma.TransactionClient
  ) {}

  async create(input: {
    communityId: string;
    name: string;
    description: string | null;
    defaultValiditySeconds: number | null;
  }): Promise<PassDefinition> {
    try {
      const row = await this.prisma.passDefinition.create({
        data: {
          communityId: input.communityId,
          name: input.name,
          description: input.description,
          defaultValiditySeconds: input.defaultValiditySeconds
        }
      });
      return toDefinition(row);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AppError(
          "CONFLICT",
          "A pass definition with this name already exists in the community."
        );
      }
      throw error;
    }
  }

  async findById(
    communityId: string,
    definitionId: string
  ): Promise<PassDefinition | null> {
    const row = await this.prisma.passDefinition.findFirst({
      where: { id: definitionId, communityId }
    });
    return row ? toDefinition(row) : null;
  }

  async list(
    communityId: string,
    query: { cursor: AdminCursor | null; limit: number }
  ): Promise<PassDefinitionPage> {
    const rows = await this.prisma.passDefinition.findMany({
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
      take: query.limit + 1
    });

    const hasMore = rows.length > query.limit;
    const page = hasMore ? rows.slice(0, query.limit) : rows;
    const last = page[page.length - 1];
    return {
      items: page.map(toDefinition),
      nextCursor:
        hasMore && last
          ? encodeCommunityCursor({
              createdAt: last.createdAt,
              id: last.id
            })
          : null
    };
  }

  async update(
    communityId: string,
    definitionId: string,
    patch: {
      name?: string;
      description?: string | null;
      state?: "active" | "inactive";
      defaultValiditySeconds?: number | null;
    }
  ): Promise<PassDefinition | null> {
    const existing = await this.prisma.passDefinition.findFirst({
      where: { id: definitionId, communityId },
      select: { id: true }
    });
    if (!existing) {
      return null;
    }
    try {
      const row = await this.prisma.passDefinition.update({
        where: { id: existing.id },
        data: {
          ...(patch.name !== undefined ? { name: patch.name } : {}),
          ...(patch.description !== undefined
            ? { description: patch.description }
            : {}),
          ...(patch.state !== undefined ? { state: patch.state } : {}),
          ...(patch.defaultValiditySeconds !== undefined
            ? { defaultValiditySeconds: patch.defaultValiditySeconds }
            : {})
        }
      });
      return toDefinition(row);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AppError(
          "CONFLICT",
          "A pass definition with this name already exists in the community."
        );
      }
      throw error;
    }
  }
}
