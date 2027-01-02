import { AppError } from "../../errors/app-error.js";
import { AuthorisationService } from "../authorisation/authorisation.service.js";
import type { AuthenticatedPrincipal } from "../auth/types.js";
import type { PassDefinitionRepository } from "./pass-definition.repository.js";
import type { PassUnitOfWork } from "./unit-of-work.js";
import type { PassDefinition, PassDefinitionPage } from "./types.js";
import { assertPassDefinitionTransition } from "./lifecycle.js";
import { parseCommunityListQuery } from "../communities/pagination.js";
import {
  parseCreatePassDefinitionInput,
  parseUpdatePassDefinitionInput
} from "./validation.js";
import {
  communityNotFound,
  requireCommunityId
} from "../administration/member.service.js";

/**
 * PassDefinition application service.
 *
 * Same authorisation and concealment model as the administration
 * services: every method authorises `passes:read`/`passes:manage`
 * against current persisted state; denials produce RESOURCE_NOT_FOUND.
 * Mutations run in ONE Serializable transaction with the Community row
 * lock acquired before the authorisation read.
 *
 * Lifecycle: `active` permits new issuance, `inactive` blocks new
 * issuance only — already-issued Passes are unaffected, and
 * reactivation is supported (see lifecycle.ts).
 */
export class PassDefinitionService {
  constructor(
    private readonly definitions: PassDefinitionRepository,
    private readonly unitOfWork: PassUnitOfWork,
    private readonly authorisation: AuthorisationService
  ) {}

  async list(
    principal: AuthenticatedPrincipal,
    communityId: string,
    query: unknown = {}
  ): Promise<PassDefinitionPage> {
    const id = requireCommunityId(communityId);
    const { cursor, limit } = parseCommunityListQuery(query);
    await this.requirePermission(principal, id, "passes:read");
    return this.definitions.list(id, { cursor, limit });
  }

  async getById(
    principal: AuthenticatedPrincipal,
    communityId: string,
    definitionId: string
  ): Promise<PassDefinition> {
    const id = requireCommunityId(communityId);
    const did = requireDefinitionId(definitionId);
    await this.requirePermission(principal, id, "passes:read");
    const definition = await this.definitions.findById(id, did);
    if (!definition) {
      throw new AppError("RESOURCE_NOT_FOUND", "Pass definition not found.");
    }
    return definition;
  }

  async create(
    principal: AuthenticatedPrincipal,
    communityId: string,
    input: unknown
  ): Promise<PassDefinition> {
    const id = requireCommunityId(communityId);
    const data = parseCreatePassDefinitionInput(input);

    return this.unitOfWork.run(async (scope) => {
      await scope.lockCommunity(id);
      const authz = new AuthorisationService(scope.authorisation);
      const decision = await authz.authorize(principal, id, "passes:manage");
      if (!decision.allowed) {
        throw communityNotFound();
      }
      return scope.passDefinitions.create({ communityId: id, ...data });
    });
  }

  /**
   * Updates mutable fields and/or the lifecycle state. State
   * transitions are validated by the authoritative lifecycle; a
   * `defaultValiditySeconds` change applies only to FUTURE issuances —
   * existing Passes keep the interval fixed at issuance.
   */
  async update(
    principal: AuthenticatedPrincipal,
    communityId: string,
    definitionId: string,
    input: unknown
  ): Promise<PassDefinition> {
    const id = requireCommunityId(communityId);
    const did = requireDefinitionId(definitionId);
    const patch = parseUpdatePassDefinitionInput(input);

    return this.unitOfWork.run(async (scope) => {
      await scope.lockCommunity(id);
      const authz = new AuthorisationService(scope.authorisation);
      const decision = await authz.authorize(principal, id, "passes:manage");
      if (!decision.allowed) {
        throw communityNotFound();
      }
      const definition = await scope.passDefinitions.findById(id, did);
      if (!definition) {
        throw new AppError("RESOURCE_NOT_FOUND", "Pass definition not found.");
      }
      if (patch.state !== undefined) {
        assertPassDefinitionTransition(definition.state, patch.state);
      }
      const updated = await scope.passDefinitions.update(id, did, patch);
      if (!updated) {
        throw new AppError("RESOURCE_NOT_FOUND", "Pass definition not found.");
      }
      return updated;
    });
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

function requireDefinitionId(id: unknown): string {
  if (typeof id !== "string" || id.trim().length === 0) {
    throw new AppError(
      "VALIDATION_FAILED",
      "Pass definition id must be a non-empty string."
    );
  }
  return id;
}
