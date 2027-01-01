import { Prisma, PrismaClient } from "@prisma/client";
import type { Community } from "@guildpass/shared-types";
import { AppError } from "../../errors/app-error.js";
import type { CommunityRepository } from "../../modules/communities/community.repository.js";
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

function isSlugConflict(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) {
    return false;
  }
  if (error.code !== "P2002") {
    return false;
  }
  const target = error.meta?.target;
  if (Array.isArray(target)) {
    return target.includes("slug");
  }
  // Older Prisma versions report target as a string.
  return typeof target === "string" && target.includes("slug");
}

function mapWriteError(error: unknown): never {
  if (isSlugConflict(error)) {
    throw new AppError(
      "CONFLICT",
      "A community with this slug already exists."
    );
  }
  if (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  ) {
    throw new AppError("CONFLICT", "The request conflicts with existing data.");
  }
  throw error;
}

/**
 * Prisma/PostgreSQL implementation of `CommunityRepository`.
 *
 * - Slug uniqueness is enforced by the database (`slug @unique`); this
 *   adapter maps the resulting P2002 violation to `AppError(CONFLICT)`
 *   rather than relying on pre-checks, so concurrent creates cannot both
 *   succeed.
 * - `update` relies on Prisma's P2025 (record not found) and returns
 *   `null` so the service can raise `RESOURCE_NOT_FOUND`.
 * - Listing uses keyset pagination on `(createdAt, id)` with `limit + 1`
 *   lookahead; queries are always bounded.
 */
export class PrismaCommunityRepository implements CommunityRepository {
  constructor(
    private readonly prisma: PrismaClient | Prisma.TransactionClient
  ) {}

  async create(input: { name: string; slug: string }): Promise<Community> {
    try {
      const row = await this.prisma.community.create({
        data: { name: input.name, slug: input.slug }
      });
      return toDomain(row);
    } catch (error) {
      mapWriteError(error);
    }
  }

  async findById(id: string): Promise<Community | null> {
    const row = await this.prisma.community.findUnique({ where: { id } });
    return row ? toDomain(row) : null;
  }

  async findBySlug(slug: string): Promise<Community | null> {
    const row = await this.prisma.community.findUnique({ where: { slug } });
    return row ? toDomain(row) : null;
  }

  async list(query: {
    cursor: CommunityCursor | null;
    limit: number;
  }): Promise<CommunityPage> {
    const rows = await this.prisma.community.findMany({
      where: query.cursor
        ? {
            OR: [
              { createdAt: { gt: query.cursor.createdAt } },
              {
                createdAt: query.cursor.createdAt,
                id: { gt: query.cursor.id }
              }
            ]
          }
        : undefined,
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: query.limit + 1
    });

    const hasMore = rows.length > query.limit;
    const page = hasMore ? rows.slice(0, query.limit) : rows;
    const last = page[page.length - 1];

    return {
      items: page.map(toDomain),
      nextCursor:
        hasMore && last
          ? encodeCommunityCursor({ createdAt: last.createdAt, id: last.id })
          : null
    };
  }

  async update(
    id: string,
    patch: { name?: string; slug?: string }
  ): Promise<Community | null> {
    try {
      const row = await this.prisma.community.update({
        where: { id },
        data: patch
      });
      return toDomain(row);
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2025"
      ) {
        return null;
      }
      mapWriteError(error);
    }
  }
}
