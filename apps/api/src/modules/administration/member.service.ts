import { AppError } from "../../errors/app-error.js";
import { AuthorisationService } from "../authorisation/authorisation.service.js";
import type { AuthenticatedPrincipal } from "../auth/types.js";
import { WalletService } from "../wallets/wallet.service.js";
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
 * UnitOfWork). The Community row lock is acquired BEFORE any
 * security-sensitive read so authorisation, authority-boundary and
 * administrator-availability checks all observe the same serialised
 * snapshot; P2034 retries re-run the whole callback with a fresh clock.
 *
 * Authority-boundary policy (Phase 06.1):
 * - An actor may not mutate a membership whose member holds permissions
 *   exceeding the actor's own — limited managers cannot suspend,
 *   revoke, expire or otherwise control more privileged members.
 * - Any mutation that transitions a membership from ineffective to
 *   effective (suspended/revoked → active, or expired → unexpired)
 *   RESTORES permissions and is treated as privilege-granting: it
 *   additionally requires `roles:manage`.
 */
export class MemberService {
  private readonly now: () => Date;

  constructor(
    private readonly members: MemberRepository,
    private readonly unitOfWork: AdministrationUnitOfWork,
    private readonly authorisation: AuthorisationService,
    options: { now?: () => Date } = {}
  ) {
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Administrator-controlled onboarding: introduces a Stellar wallet
   * to the community with an active Membership. EVERYTHING — wallet
   * identity resolution, member creation, membership creation and
   * optional role assignment — runs inside ONE transaction AFTER
   * authorisation, so an unauthorised request or a failed onboarding
   * leaves no persistent records of any kind. The Wallet record is
   * find-or-created on the CALLER's network — a Wallet row is an
   * identity record only and is never proof of authentication.
   */
  async onboard(
    principal: AuthenticatedPrincipal,
    communityId: string,
    input: unknown
  ): Promise<MemberView> {
    const id = requireCommunityId(communityId);
    const parsed = parseOnboardMemberInput(input);

    return this.unitOfWork.run(async (scope) => {
      await scope.lockCommunity(id);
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

      // Wallet identity is resolved/created only now — after every
      // authorisation check — inside the same transaction. A rollback
      // therefore removes the Wallet row too when it was created here.
      const wallet = await new WalletService(scope.wallets).ensure(
        parsed.walletAddress,
        principal.network
      );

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
   * as active.
   *
   * Every mutation is guarded by:
   * - the authority boundary: the member's union of role permissions
   *   must be a subset of the actor's own (PERMISSION_DENIED);
   * - the restoration rule: ineffective → effective transitions
   *   additionally require `roles:manage`;
   * - the administrator guard: durable/effective administrator counts
   *   are checked before and after INSIDE the same locked transaction,
   *   so future expiry assignment, suspension, revocation, permission
   *   stripping and assignment removal cannot eliminate the community's
   *   last administrator — including under concurrency.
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

    return this.unitOfWork.run(async (scope) => {
      // Fresh clock per transaction attempt — retries never evaluate
      // expiry against a stale timestamp.
      const now = this.now();
      await scope.lockCommunity(id);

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
      const restoresAccess = !wasEffective && stillEffective;

      // Authority boundary: an actor may not control a member whose
      // role permissions exceed their own — this covers suspension,
      // revocation, expiry changes and restoration uniformly.
      const memberPermissions = await scope.members.getMemberPermissions(
        id,
        mid
      );
      assertWithinActorAuthority(
        memberPermissions,
        new Set(decision.permissions)
      );

      // Restoration is privilege-granting: re-arming a membership
      // restores whatever permissions the member's roles currently
      // confer, so it requires roles:manage in addition to
      // members:manage. The subset rule above already guarantees the
      // restored set cannot exceed the actor's own authority.
      if (restoresAccess) {
        const roleDecision = await authz.authorize(principal, id, "roles:manage");
        if (!roleDecision.allowed) {
          throw new AppError(
            "PERMISSION_DENIED",
            "Restoring membership access requires roles:manage authority."
          );
        }
      }

      const persist = () =>
        scope.members.updateMembership(id, mid, {
          state: patch.state,
          expiresAt: patch.expiresAt
        });

      // The administrator guard runs on EVERY membership mutation —
      // not only access-reducing ones — because assigning a FUTURE
      // expiry keeps a member effectively active today while
      // eliminating them as a durable administrator tomorrow.
      return withAdministratorGuard(scope, id, now, async () => {
        const updated = await persist();
        if (!updated) {
          throw communityNotFound();
        }
        return updated;
      });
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
