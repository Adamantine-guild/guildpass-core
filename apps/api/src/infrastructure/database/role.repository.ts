import { Prisma, PrismaClient } from "@prisma/client";
import { AppError } from "../../errors/app-error.js";
import type { RoleRepository } from "../../modules/administration/role.repository.js";
import type {
  AdminCursor,
  RoleAssignment,
  RoleDefinition,
  RolePage
} from "../../modules/administration/types.js";
import { encodeCommunityCursor } from "../../modules/communities/pagination.js";

type RoleRow = {
  id: string;
  communityId: string;
  name: string;
  description: string | null;
  permissions: string[];
  createdAt: Date;
  updatedAt: Date;
};

function toRole(row: RoleRow): RoleDefinition {
  return {
    id: row.id,
    communityId: row.communityId,
    name: row.name,
    description: row.description,
    permissions: row.permissions,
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

function isNotFound(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    (error.code === "P2025" || error.code === "P2003")
  );
}

/**
 * Prisma/PostgreSQL implementation of `RoleRepository`.
 *
 * - Role names are unique per community (`@@unique([communityId,name])`);
 *   P2002 maps to CONFLICT.
 * - Every lookup is scoped by communityId; the compound foreign keys on
 *   RoleAssignment make cross-community assignment impossible at the
 *   database level.
 * - `remove` relies on the existing cascade: deleting a RoleDefinition
 *   removes its RoleAssignments. Callers must run the
 *   last-administrator guard in the same transaction.
 */
export class PrismaRoleRepository implements RoleRepository {
  constructor(
    private readonly prisma: PrismaClient | Prisma.TransactionClient
  ) {}

  async create(input: {
    communityId: string;
    name: string;
    description: string | null;
    permissions: string[];
  }): Promise<RoleDefinition> {
    try {
      const row = await this.prisma.roleDefinition.create({
        data: {
          communityId: input.communityId,
          name: input.name,
          description: input.description,
          permissions: input.permissions
        }
      });
      return toRole(row);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AppError(
          "CONFLICT",
          "A role with this name already exists in the community."
        );
      }
      throw error;
    }
  }

  async findById(
    communityId: string,
    roleId: string
  ): Promise<RoleDefinition | null> {
    const row = await this.prisma.roleDefinition.findFirst({
      where: { id: roleId, communityId }
    });
    return row ? toRole(row) : null;
  }

  async list(
    communityId: string,
    query: { cursor: AdminCursor | null; limit: number }
  ): Promise<RolePage> {
    const rows = await this.prisma.roleDefinition.findMany({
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
      items: page.map(toRole),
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
    roleId: string,
    patch: {
      name?: string;
      description?: string | null;
      permissions?: string[];
    }
  ): Promise<RoleDefinition | null> {
    const existing = await this.prisma.roleDefinition.findFirst({
      where: { id: roleId, communityId },
      select: { id: true }
    });
    if (!existing) {
      return null;
    }
    try {
      const row = await this.prisma.roleDefinition.update({
        where: { id: existing.id },
        data: {
          ...(patch.name !== undefined ? { name: patch.name } : {}),
          ...(patch.description !== undefined
            ? { description: patch.description }
            : {}),
          ...(patch.permissions !== undefined
            ? { permissions: patch.permissions }
            : {})
        }
      });
      return toRole(row);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AppError(
          "CONFLICT",
          "A role with this name already exists in the community."
        );
      }
      throw error;
    }
  }

  async remove(communityId: string, roleId: string): Promise<boolean> {
    const existing = await this.prisma.roleDefinition.findFirst({
      where: { id: roleId, communityId },
      select: { id: true }
    });
    if (!existing) {
      return false;
    }
    await this.prisma.roleDefinition.delete({ where: { id: existing.id } });
    return true;
  }

  async assignRole(input: {
    communityId: string;
    memberId: string;
    roleDefinitionId: string;
  }): Promise<RoleAssignment> {
    try {
      const row = await this.prisma.roleAssignment.create({
        data: {
          communityId: input.communityId,
          memberId: input.memberId,
          roleDefinitionId: input.roleDefinitionId
        }
      });
      return {
        id: row.id,
        memberId: row.memberId,
        roleDefinitionId: row.roleDefinitionId,
        communityId: row.communityId,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt
      };
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AppError(
          "CONFLICT",
          "This role is already assigned to the member."
        );
      }
      if (isNotFound(error)) {
        throw new AppError("RESOURCE_NOT_FOUND", "Member or role not found.");
      }
      throw error;
    }
  }

  async unassignRole(
    communityId: string,
    memberId: string,
    roleDefinitionId: string
  ): Promise<boolean> {
    const result = await this.prisma.roleAssignment.deleteMany({
      where: {
        communityId,
        memberId,
        roleDefinitionId
      }
    });
    return result.count > 0;
  }
}
