import { AppError } from "../../errors/app-error.js";
import { AuthorisationService } from "../authorisation/authorisation.service.js";
import type { AuthenticatedPrincipal } from "../auth/types.js";
import type { WalletService } from "../wallets/wallet.service.js";
import type { MemberRepository } from "./member.repository.js";
import type { AdministrationUnitOfWork } from "./unit-of-work.js";
import type { MemberPage, MemberView, Membership } from "./types.js";
import { assertMembershipTransition } from "./lifecycle.js";
import { withAdministratorGuard } from "./admin-guard.js";
import { parseCommunityListQuery } from "../communities/pagination.js";
import {
  parseMembershipPatchInput,
  parseOnboardMemberInput
} from "./validation.js";

/**
 * Member and Membership application service.
 *
 * All methods take the authenticated principal; authorisation is
 * enforced against CURRENT persisted state via AuthorisationService —
 * never token claims. Resource concealment: any authorisation denial on
 * a community-scoped resource produces RESOURCE_NOT_FOUND (404),
 * identical to a nonexistent community.
 *
 * Mutations run inside ONE Serializable transaction (Administration-
 * UnitOfWork) so the permission check, the write and the
 * last-administrator guard observe a consistent, serialised snapshot.
 */
export class MemberService {
  private readonly now: () => Date;

  constructor(
    private readonly members: MemberRepository,
    private readonly wallets: WalletService,
    private readonly unitOfWork: AdministrationUnitOfWork,
    private readonly authorisation: AuthorisationService,
    options: { now?: () => Date } = {}
  ) {
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Administrator-controlled onboarding: introduces a Stellar wallet
   * to the community with an active Membership. The Wallet record is
   * find-or-created on the CALLER's network — a Wallet row is an
   * identity record only and is never proof of authentication. The
   * wallet owner gains no privileges until they authenticate and hold
   * an authorised role assignment.
   */
  async onboard(
    principal: AuthenticatedPrincipal,
    communityId: string,
    input: unknown
  ): Promise<MemberView> {
    const id = requireCommunityId(communityId);
    const parsed = parseOnboardMemberInput(input);

    // Wallet identity resolution happens before the transaction; an
    // orphaned Wallet row (member creation later failing) is harmless —
    // Wallets exist independently of membership.
    const wallet = await this.wallets.ensure(
      parsed.walletAddress,
      principal.network
    );

    return this.unitOfWork.run(async (scope) => {
      const authz = new AuthorisationService(scope.authorisation);
      const decision = await authz.authorize(principal, id, "members:manage");
      if (!decision.allowed) {
        throw communityNotFound();
      }

      const roleIds = parsed.roleIds ?? [];
      if (roleIds.length > 0) {
        // Assigning roles at onboarding is a privilege-granting
        // operation: it requires roles:manage AND the no-escalation
        // rule (granted permissions ⊆ actor's own permissions).
        const roleDecision = await authz.authorize(principal, id, "roles:manage");
        if (!roleDecision.allowed) {
          throw communityNotFound();
        }
        const held = new Set(decision.permissions);
        for (const roleId of roleIds) {
          const role = await scope.roles.findById(id, roleId);
          if (!role) {
            throw new AppError("RESOURCE_NOT_FOUND", "Role not found.");
          }
          assertWithinActorAuthority(role.permissions, held);
        }
      }

      const member = await scope.members.createWithMembership({
        communityId: id,
        walletId: wallet.id
      });

      for (const roleId of roleIds) {
        await scope.roles.assignRole({
          communityId: id,
          memberId: member.id,
          roleDefinitionId: roleId
        });
      }

      const view = await scope.members.findById(id, member.id);
      return view ?? member;
    });
  }

  async list(
    principal: AuthenticatedPrincipal,
    communityId: string,
    query: unknown = {}
  ): Promise<MemberPage> {
    const id = requireCommunityId(communityId);
    const { cursor, limit } = parseCommunityListQuery(query);
    await this.requirePermission(principal, id, "members:read");
    return this.members.list(id, { cursor, limit });
  }

  async getById(
    principal: AuthenticatedPrincipal,
    communityId: string,
    memberId: string
  ): Promise<MemberView> {
    const id = requireCommunityId(communityId);
    const mid = requireMemberId(memberId);
    await this.requirePermission(principal, id, "members:read");
    const member = await this.members.findById(id, mid);
    if (!member) {
      throw communityNotFound();
    }
    return member;
  }

  /**
   * Applies a membership lifecycle transition and/or expiry change.
   * Missing Membership records are an error — never silently treated
   * as active. Transitions that could eliminate the community's last
   * effective administrator are rejected inside the transaction.
   */
  async updateMembership(
    principal: AuthenticatedPrincipal,
    communityId: string,
    memberId: string,
    input: unknown
  ): Promise<Membership> {
    const id = requireCommunityId(communityId);
    const mid = requireMemberId(memberId);
    const patch = parseMembershipPatchInput(input);
    const now = this.now();

    return this.unitOfWork.run(async (scope) => {
      const authz = new AuthorisationService(scope.authorisation);
      const decision = await authz.authorize(principal, id, "members:manage");
      if (!decision.allowed) {
        throw communityNotFound();
      }

      const member = await scope.members.findById(id, mid);
      if (!member || !member.membership) {
        throw communityNotFound();
      }
      const current = member.membership;

      if (patch.state !== undefined) {
        assertMembershipTransition(current.state, patch.state);
      }

      const nextState = patch.state ?? current.state;
      const nextExpiresAt =
        patch.expiresAt !== undefined ? patch.expiresAt : current.expiresAt;
      const wasEffective =
        current.state === "active" &&
        (current.expiresAt === null || current.expiresAt.getTime() > now.getTime());
      const stillEffective =
        nextState === "active" &&
        (nextExpiresAt === null || nextExpiresAt.getTime() > now.getTime());
      const reducesAccess = wasEffective && !stillEffective;

      const persist = () =>
        scope.members.updateMembership(id, mid, {
          state: patch.state,
          expiresAt: patch.expiresAt
        });

      if (reducesAccess) {
        return withAdministratorGuard(scope, id, now, async () => {
          const updated = await persist();
          if (!updated) {
            throw communityNotFound();
          }
          return updated;
        });
      }

      const updated = await persist();
      if (!updated) {
        throw communityNotFound();
      }
      return updated;
    });
  }

  private async requirePermission(
    principal: AuthenticatedPrincipal,
    communityId: string,
    permission: "members:read"
  ): Promise<void> {
    const decision = await this.authorisation.authorize(
      principal,
      communityId,
      permission
    );
    if (!decision.allowed) {
      throw communityNotFound();
    }
  }
}

/** Escalation guard: granted permissions must be a subset of the actor's. */
export function assertWithinActorAuthority(
  granted: readonly string[],
  actorPermissions: ReadonlySet<string>
): void {
  const excess = granted.filter((p) => !actorPermissions.has(p));
  if (excess.length > 0) {
    throw new AppError(
      "PERMISSION_DENIED",
      "Cannot grant permissions the actor does not hold."
    );
  }
}

export function requireCommunityId(id: unknown): string {
  if (typeof id !== "string" || id.trim().length === 0) {
    throw new AppError("VALIDATION_FAILED", "Community id must be a non-empty string.");
  }
  return id;
}

function requireMemberId(id: unknown): string {
  if (typeof id !== "string" || id.trim().length === 0) {
    throw new AppError("VALIDATION_FAILED", "Member id must be a non-empty string.");
  }
  return id;
}

export function communityNotFound(): AppError {
  return new AppError("RESOURCE_NOT_FOUND", "Community not found.");
}
