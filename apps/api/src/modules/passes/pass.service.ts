import { AppError } from "../../errors/app-error.js";
import { AuthorisationService } from "../authorisation/authorisation.service.js";
import type { AuthenticatedPrincipal } from "../auth/types.js";
import type { PassRepository } from "./pass.repository.js";
import type { PassUnitOfWork } from "./unit-of-work.js";
import type {
  PassPage,
  PassRecordPage,
  PassState,
  PassView,
  PassWithHolder
} from "./types.js";
import { evaluatePassValidity } from "./validity.js";
import { assertPassTransition } from "./lifecycle.js";
import { parseCommunityListQuery } from "../communities/pagination.js";
import {
  parseIssuePassInput,
  parsePassListQuery,
  parsePassStateInput
} from "./validation.js";
import {
  communityNotFound,
  requireCommunityId
} from "../administration/member.service.js";

/**
 * Issued-Pass application service.
 *
 * Authorisation model (same as administration): community-scoped
 * endpoints require `passes:read` (inspection) or `passes:manage`
 * (issuance and lifecycle); denials are concealed as 404. Holder
 * self-service (`listMine`) derives identity from the authenticated
 * principal's wallet — never from request input — and returns only the
 * caller's own credentials across communities, including historical
 * (suspended/expired/revoked) records; it grants no community access.
 *
 * Issuance runs inside ONE Serializable transaction with the Community
 * row lock taken BEFORE the authorisation read, so eligibility
 * (definition active, member exists, membership active+unexpired) and
 * the live-duplicate check are evaluated on a serialised snapshot and
 * re-evaluated on every retry. Issuer identity comes from the
 * authenticated principal's Member record — never the request body.
 *
 * Duplicate policy: at most ONE non-revoked, unexpired Pass per
 * (member, definition). Suspended and scheduled Passes block
 * re-issuance; expired Passes do not (renewal = new Pass). A revoked
 * Pass never blocks — revocation is terminal and replacements get new
 * identifiers.
 */
export class PassService {
  private readonly now: () => Date;

  constructor(
    private readonly passes: PassRepository,
    private readonly unitOfWork: PassUnitOfWork,
    private readonly authorisation: AuthorisationService,
    options: { now?: () => Date } = {}
  ) {
    this.now = options.now ?? (() => new Date());
  }

  async list(
    principal: AuthenticatedPrincipal,
    communityId: string,
    query: unknown = {}
  ): Promise<PassPage> {
    const id = requireCommunityId(communityId);
    const parsed = parsePassListQuery(query);
    await this.requirePermission(principal, id, "passes:read");
    const page = await this.passes.list(id, parsed);
    return this.toPage(page);
  }

  async getById(
    principal: AuthenticatedPrincipal,
    communityId: string,
    passId: string
  ): Promise<PassView> {
    const id = requireCommunityId(communityId);
    const pid = requirePassId(passId);
    await this.requirePermission(principal, id, "passes:read");
    const pass = await this.passes.findById(id, pid);
    if (!pass) {
      throw communityNotFound();
    }
    return this.toView(pass);
  }

  /**
   * Issues a Pass to an eligible community member. Eligibility:
   * passes:manage authority, active PassDefinition in the community,
   * existing Member with an active unexpired Membership, valid
   * requested interval, no live duplicate. The validity interval is
   * resolved ONCE here: explicit expiresAt wins; otherwise the
   * definition default applies; otherwise the Pass never expires.
   */
  async issue(
    principal: AuthenticatedPrincipal,
    communityId: string,
    input: unknown
  ): Promise<PassView> {
    const id = requireCommunityId(communityId);
    const parsed = parseIssuePassInput(input);

    const record = await this.unitOfWork.run(async (scope) => {
      const now = this.now();
      await scope.lockCommunity(id);
      const authz = new AuthorisationService(scope.authorisation);
      const decision = await authz.authorize(principal, id, "passes:manage");
      if (!decision.allowed || !decision.memberId) {
        throw communityNotFound();
      }

      const definition = await scope.passDefinitions.findById(
        id,
        parsed.passDefinitionId
      );
      if (!definition) {
        throw new AppError("RESOURCE_NOT_FOUND", "Pass definition not found.");
      }
      if (definition.state !== "active") {
        throw new AppError(
          "CONFLICT",
          "This pass definition is not active and cannot issue new passes."
        );
      }

      const member = await scope.members.findById(id, parsed.memberId);
      if (!member) {
        throw new AppError("RESOURCE_NOT_FOUND", "Member not found.");
      }
      const membership = member.membership;
      const membershipActive =
        membership !== null &&
        membership.state === "active" &&
        (membership.expiresAt === null ||
          membership.expiresAt.getTime() > now.getTime());
      if (!membershipActive) {
        throw new AppError(
          "CONFLICT",
          "Passes can only be issued to members with an active membership."
        );
      }

      const validFrom = parsed.validFrom ?? now;
      const expiresAt = resolveExpiresAt(
        parsed.expiresAt,
        definition.defaultValiditySeconds,
        validFrom,
        now
      );

      const duplicate = await scope.passes.findLiveDuplicate(
        id,
        member.id,
        definition.id,
        now
      );
      if (duplicate) {
        throw new AppError(
          "CONFLICT",
          "This member already holds a non-revoked, unexpired pass for this definition."
        );
      }

      return scope.passes.create({
        communityId: id,
        passDefinitionId: definition.id,
        memberId: member.id,
        issuedByMemberId: decision.memberId,
        state: "active",
        issuedAt: now,
        validFrom,
        expiresAt,
        revokedAt: null
      });
    });

    return this.toView(await this.withHolder(id, record.id));
  }

  /**
   * Applies a Pass lifecycle transition (suspend/resume/revoke).
   * Revocation is terminal; `revokedAt` is persisted on transition to
   * `revoked`. Identical-state writes are idempotent no-ops.
   * Passes grant no permissions, so no member/role authority boundary
   * applies — `passes:manage` alone governs credential lifecycle.
   */
  async setState(
    principal: AuthenticatedPrincipal,
    communityId: string,
    passId: string,
    input: unknown
  ): Promise<PassView> {
    const id = requireCommunityId(communityId);
    const pid = requirePassId(passId);
    const { state } = parsePassStateInput(input);

    const record = await this.unitOfWork.run(async (scope) => {
      const now = this.now();
      await scope.lockCommunity(id);
      const authz = new AuthorisationService(scope.authorisation);
      const decision = await authz.authorize(principal, id, "passes:manage");
      if (!decision.allowed) {
        throw communityNotFound();
      }
      const pass = await scope.passes.findById(id, pid);
      if (!pass) {
        throw new AppError("RESOURCE_NOT_FOUND", "Pass not found.");
      }
      assertPassTransition(pass.state as PassState, state);
      return scope.passes.updateState(id, pid, {
        state,
        ...(state === "revoked" ? { revokedAt: now } : {})
      });
    });
    if (!record) {
      throw new AppError("RESOURCE_NOT_FOUND", "Pass not found.");
    }
    return this.toView(record);
  }

  /**
   * Holder self-service: lists the caller's own Passes across all
   * communities, including suspended/expired/revoked history. Identity
   * derives from the authenticated wallet; no community permission is
   * required or implied.
   */
  async listMine(
    principal: AuthenticatedPrincipal,
    query: unknown = {}
  ): Promise<PassPage> {
    const { cursor, limit } = parseCommunityListQuery(query);
    const page = await this.passes.listByWallet(principal.walletId, {
      cursor,
      limit
    });
    return this.toPage(page);
  }

  private toView(record: PassWithHolder): PassView {
    const { holderMembership, ...pass } = record;
    return {
      ...pass,
      validity: evaluatePassValidity({
        state: pass.state,
        validFrom: pass.validFrom,
        expiresAt: pass.expiresAt,
        now: this.now(),
        membership: holderMembership
      })
    };
  }

  private toPage(page: PassRecordPage): PassPage {
    return {
      items: page.items.map((item) => this.toView(item)),
      nextCursor: page.nextCursor
    };
  }

  /** Re-reads a just-written Pass with holder context for the view. */
  private async withHolder(
    communityId: string,
    passId: string
  ): Promise<PassWithHolder> {
    const pass = await this.passes.findById(communityId, passId);
    if (!pass) {
      throw new AppError("INTERNAL_ERROR", "Issued pass could not be loaded.");
    }
    return pass;
  }

  private async requirePermission(
    principal: AuthenticatedPrincipal,
    communityId: string,
    permission: "passes:read"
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

/**
 * Resolves the final expiresAt once at issuance.
 * Precedence: explicit request value (including explicit null =
 * non-expiring) > definition defaultValiditySeconds > null.
 * `expiresAt` must be strictly after BOTH validFrom and now — a Pass
 * that is already expired at issuance is rejected.
 */
function resolveExpiresAt(
  requested: Date | null | undefined,
  defaultValiditySeconds: number | null,
  validFrom: Date,
  now: Date
): Date | null {
  let expiresAt: Date | null;
  if (requested !== undefined) {
    expiresAt = requested;
  } else if (defaultValiditySeconds !== null) {
    expiresAt = new Date(
      validFrom.getTime() + defaultValiditySeconds * 1000
    );
  } else {
    expiresAt = null;
  }

  if (expiresAt === null) {
    return null;
  }
  if (Number.isNaN(expiresAt.getTime())) {
    throw new AppError("VALIDATION_FAILED", "expiresAt is not a valid instant.");
  }
  if (expiresAt.getTime() <= validFrom.getTime()) {
    throw new AppError(
      "VALIDATION_FAILED",
      "expiresAt must be after validFrom."
    );
  }
  if (expiresAt.getTime() <= now.getTime()) {
    throw new AppError(
      "VALIDATION_FAILED",
      "expiresAt must be in the future."
    );
  }
  return expiresAt;
}

function requirePassId(id: unknown): string {
  if (typeof id !== "string" || id.trim().length === 0) {
    throw new AppError("VALIDATION_FAILED", "Pass id must be a non-empty string.");
  }
  return id;
}
