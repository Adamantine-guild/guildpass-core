import { AppError } from "../../errors/app-error.js";
import type { Community, CommunityPage } from "./types.js";
import type { CommunityService } from "./community.service.js";
import { AuthorisationService } from "../authorisation/authorisation.service.js";
import type { AuthenticatedPrincipal } from "../auth/types.js";
import type { AccessibleCommunityRepository } from "./community-access.repository.js";
import type { CommunityUnitOfWork } from "./community-unit-of-work.js";
import { parseCommunityListQuery } from "./pagination.js";
import { parseUpdateCommunityInput } from "./validation.js";

/**
 * Authorised public Community access service.
 *
 * Every method takes the authenticated principal and enforces
 * community-scoped authorisation against CURRENT persisted state —
 * never token claims. Resource concealment policy: any Community that
 * does not exist OR that the caller may not access produces the same
 * `RESOURCE_NOT_FOUND` (404); authorisation reasons are never exposed.
 *
 * - `list` scopes at the database query level over the authorised
 *   dataset (active, unexpired membership + explicit permission).
 * - `getById` authorises `community:read` then loads the record.
 * - `update` authorises `community:update` and performs the update
 *   inside ONE Serializable transaction, so a concurrent membership
 *   suspension or permission revocation cannot slip between the check
 *   and the write (TOCTOU).
 */
export class CommunityAccessService {
  private readonly now: () => Date;

  constructor(
    private readonly authorisation: AuthorisationService,
    private readonly communities: CommunityService,
    private readonly accessible: AccessibleCommunityRepository,
    private readonly unitOfWork: CommunityUnitOfWork,
    options: { now?: () => Date } = {}
  ) {
    this.now = options.now ?? (() => new Date());
  }

  async list(
    principal: AuthenticatedPrincipal,
    query: unknown = {}
  ): Promise<CommunityPage> {
    const { cursor, limit } = parseCommunityListQuery(query);
    return this.accessible.listAccessible({
      walletId: principal.walletId,
      permission: "community:read",
      cursor,
      limit,
      now: this.now()
    });
  }

  async getById(
    principal: AuthenticatedPrincipal,
    communityId: string
  ): Promise<Community> {
    const id = requireCommunityId(communityId);
    const decision = await this.authorisation.authorize(
      principal,
      id,
      "community:read"
    );
    if (!decision.allowed) {
      throw communityNotFound();
    }
    // Community exists (authorisation resolved it); a concurrent delete
    // still surfaces as the same concealed 404 via the service.
    return this.communities.getById(id);
  }

  async update(
    principal: AuthenticatedPrincipal,
    communityId: string,
    input: unknown
  ): Promise<Community> {
    const id = requireCommunityId(communityId);
    // Pure validation happens before the transaction opens.
    const patch = parseUpdateCommunityInput(input);

    return this.unitOfWork.run(async (scope) => {
      // AuthorisationService bound to the transaction's repositories:
      // the decision and the update share one Serializable snapshot.
      const authorisation = new AuthorisationService(scope.authorisation);
      const decision = await authorisation.authorize(
        principal,
        id,
        "community:update"
      );
      if (!decision.allowed) {
        throw communityNotFound();
      }
      const updated = await scope.communities.update(id, patch);
      if (!updated) {
        throw communityNotFound();
      }
      return updated;
    });
  }
}

function requireCommunityId(id: unknown): string {
  if (typeof id !== "string" || id.trim().length === 0) {
    throw new AppError("VALIDATION_FAILED", "Community id must be a non-empty string.");
  }
  return id;
}

function communityNotFound(): AppError {
  return new AppError("RESOURCE_NOT_FOUND", "Community not found.");
}
