import type { Community } from "./types.js";
import type { CommunityBootstrapRepository } from "./community-bootstrap.repository.js";
import type { AuthenticatedPrincipal } from "../auth/types.js";
import {
  COMMUNITY_OWNER_PERMISSIONS,
  COMMUNITY_OWNER_ROLE_NAME
} from "../authorisation/permissions.js";
import { parseCreateCommunityInput } from "./validation.js";

/**
 * Public Community creation workflow.
 *
 * The ONLY application entry point allowed to create Communities on
 * behalf of an authenticated wallet. It atomically bootstraps initial
 * administrative ownership: Community → Member → active Membership →
 * owner RoleDefinition → RoleAssignment, all inside one database
 * transaction (enforced by the repository implementation).
 *
 * The creator identity comes exclusively from the authenticated
 * principal — the request body can only carry `name` and `slug`; any
 * attempt to supply wallet/owner/role fields is rejected by input
 * validation. `CommunityService.create` remains an internal operation
 * and must not be wired to public routes.
 */
export class CommunityCreationService {
  constructor(private readonly bootstrap: CommunityBootstrapRepository) {}

  async createCommunity(
    principal: AuthenticatedPrincipal,
    input: unknown
  ): Promise<Community> {
    const { name, slug } = parseCreateCommunityInput(input);

    return this.bootstrap.createCommunityWithOwner({
      name,
      slug,
      walletId: principal.walletId,
      ownerRoleName: COMMUNITY_OWNER_ROLE_NAME,
      ownerPermissions: COMMUNITY_OWNER_PERMISSIONS
    });
  }
}
