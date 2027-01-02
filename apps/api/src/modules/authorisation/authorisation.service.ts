import { AppError } from "../../errors/app-error.js";
import type { AuthenticatedPrincipal } from "../auth/types.js";
import type { AuthorisationRepository } from "./authorisation.repository.js";
import {
  isCommunityPermission,
  knownPermissions,
  type CommunityPermission
} from "./permissions.js";

/**
 * Community-scoped authorisation service.
 *
 * Deny-by-default: every check starts from zero permissions and only
 * permissions explicitly persisted on RoleDefinitions assigned to the
 * member's Member record (within the target community) can grant access.
 *
 * Membership gates all permission checks:
 * - no Member record            → denied (not_a_member)
 * - no Membership or state≠active → denied (membership_inactive)
 * - expiresAt in the past       → denied (membership_expired)
 *
 * Role assignments are community-scoped at the database level (compound
 * foreign keys), so a Member can never hold a role defined by another
 * community.
 */

export type AuthorisationDenyReason =
  | "community_not_found"
  | "not_a_member"
  | "membership_inactive"
  | "membership_expired"
  | "unknown_permission"
  | "missing_permission";

export interface AuthorisationDecision {
  allowed: boolean;
  reason: AuthorisationDenyReason | null;
  /** Member record id in the target community, when one exists. */
  memberId: string | null;
  /** Permissions the member currently holds in this community. */
  permissions: CommunityPermission[];
}

export interface AuthorisationServiceOptions {
  /** Injectable clock for deterministic expiry tests. */
  now?: () => Date;
}

const ACTIVE_MEMBERSHIP_STATE = "active";

export class AuthorisationService {
  private readonly now: () => Date;

  constructor(
    private readonly authorisation: AuthorisationRepository,
    options: AuthorisationServiceOptions = {}
  ) {
    this.now = options.now ?? (() => new Date());
  }

  async authorize(
    principal: AuthenticatedPrincipal,
    communityId: string,
    permission: string
  ): Promise<AuthorisationDecision> {
    if (typeof communityId !== "string" || communityId.trim().length === 0) {
      throw new AppError("VALIDATION_FAILED", "A community id is required.");
    }
    if (typeof permission !== "string" || permission.trim().length === 0) {
      throw new AppError("VALIDATION_FAILED", "A permission is required.");
    }

    // Unknown permissions are denied outright — they can never be granted.
    if (!isCommunityPermission(permission)) {
      return {
        allowed: false,
        reason: "unknown_permission",
        memberId: null,
        permissions: []
      };
    }

    const context = await this.authorisation.getAccessContext(
      communityId,
      principal.walletId
    );

    if (!context.communityExists) {
      return {
        allowed: false,
        reason: "community_not_found",
        memberId: null,
        permissions: []
      };
    }
    if (!context.member) {
      return {
        allowed: false,
        reason: "not_a_member",
        memberId: null,
        permissions: []
      };
    }

    const membership = context.member.membership;
    const granted = knownPermissions(context.member.permissions);
    const memberId = context.member.memberId;

    if (!membership || membership.state !== ACTIVE_MEMBERSHIP_STATE) {
      return {
        allowed: false,
        reason: "membership_inactive",
        memberId,
        permissions: granted
      };
    }
    if (membership.expiresAt && membership.expiresAt.getTime() <= this.now().getTime()) {
      return {
        allowed: false,
        reason: "membership_expired",
        memberId,
        permissions: granted
      };
    }

    if (!granted.includes(permission)) {
      return {
        allowed: false,
        reason: "missing_permission",
        memberId,
        permissions: granted
      };
    }

    return { allowed: true, reason: null, memberId, permissions: granted };
  }
}
