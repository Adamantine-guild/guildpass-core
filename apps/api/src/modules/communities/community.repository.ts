import type { Community, CommunityCursor, CommunityPage } from "./types.js";

/**
 * Persistence contract for Communities.
 *
 * Framework-independent: no Fastify, no Prisma types. Implementations
 * live in `infrastructure/database/`; domain services depend only on
 * this interface.
 *
 * Semantics:
 * - `create`/`update` throw `AppError(CONFLICT)` when the slug unique
 *   constraint is violated.
 * - `findById`/`findBySlug` return `null` when absent.
 * - `update` returns `null` when the target does not exist.
 * - `list` performs bounded keyset pagination ordered by
 *   `(createdAt, id)`; callers pass an already-decoded cursor position.
 */
export interface CommunityRepository {
  create(input: { name: string; slug: string }): Promise<Community>;

  findById(id: string): Promise<Community | null>;

  findBySlug(slug: string): Promise<Community | null>;

  list(query: {
    cursor: CommunityCursor | null;
    limit: number;
  }): Promise<CommunityPage>;

  update(
    id: string,
    patch: { name?: string; slug?: string }
  ): Promise<Community | null>;
}
