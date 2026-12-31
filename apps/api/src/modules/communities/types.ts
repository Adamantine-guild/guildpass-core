import type { Community } from "@guildpass/shared-types";

/**
 * Community domain contracts.
 *
 * `Community` is the canonical internal entity. "Guild" is a
 * product-facing alias used by frontend/SDK surfaces; it is not a
 * separate domain concept and has no dedicated model.
 *
 * These contracts are framework-independent: no Fastify types, no Prisma
 * types, no transport concerns.
 */

export type { Community };

/** Fields a caller may supply when creating a Community. */
export interface CreateCommunityInput {
  name: string;
  slug: string;
}

/**
 * Mutable Community fields. `id`, `createdAt` and `updatedAt` are
 * immutable and cannot appear here.
 */
export interface UpdateCommunityInput {
  name?: string;
  slug?: string;
}

/** Opaque pagination query for Community listing. */
export interface ListCommunitiesQuery {
  cursor?: string;
  limit?: number;
}

export interface CommunityPage {
  items: Community[];
  /** Opaque continuation cursor; `null` when no further pages exist. */
  nextCursor: string | null;
}

/** Decoded keyset position used internally by the repository layer. */
export interface CommunityCursor {
  createdAt: Date;
  id: string;
}
