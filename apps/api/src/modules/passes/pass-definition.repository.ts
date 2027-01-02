import type {
  AdminCursor,
  PassDefinition,
  PassDefinitionPage
} from "./types.js";

/**
 * Persistence boundary for PassDefinitions. Framework- and
 * Prisma-free; all queries are community-scoped.
 */
export interface PassDefinitionRepository {
  create(input: {
    communityId: string;
    name: string;
    description: string | null;
    defaultValiditySeconds: number | null;
  }): Promise<PassDefinition>;

  findById(
    communityId: string,
    definitionId: string
  ): Promise<PassDefinition | null>;

  list(
    communityId: string,
    query: { cursor: AdminCursor | null; limit: number }
  ): Promise<PassDefinitionPage>;

  /**
   * Updates mutable definition fields. Returns null when the
   * definition does not exist. Duplicate (communityId, name) must
   * surface as AppError CONFLICT.
   */
  update(
    communityId: string,
    definitionId: string,
    patch: {
      name?: string;
      description?: string | null;
      state?: "active" | "inactive";
      defaultValiditySeconds?: number | null;
    }
  ): Promise<PassDefinition | null>;
}
