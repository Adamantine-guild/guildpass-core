/**
 * Pass domain contracts (GuildPass Core V2, Phase 07).
 *
 * A PassDefinition is a reusable, community-controlled credential
 * template. A Pass is an individual off-chain credential issued under a
 * definition to a specific community Member. Neither is a Membership:
 * membership governs community access; a Pass is a portable credential
 * record whose operational validity is evaluated separately (Phase 08
 * consumes `evaluatePassValidity`).
 */

export const PASS_DEFINITION_STATES = ["active", "inactive"] as const;

export type PassDefinitionState = (typeof PASS_DEFINITION_STATES)[number];

export interface PassDefinition {
  id: string;
  communityId: string;
  /** Display name, unique per community. */
  name: string;
  description: string | null;
  /**
   * `active` permits new issuance; `inactive` blocks new issuance but
   * does NOT revoke or invalidate already-issued Passes.
   */
  state: PassDefinitionState;
  /**
   * Optional default validity duration in seconds applied at issuance
   * when the request does not supply an explicit `expiresAt`.
   * `null` means issued Passes do not expire unless asked otherwise.
   */
  defaultValiditySeconds: number | null;
  createdAt: Date;
  updatedAt: Date;
}

export const PASS_STATES = ["active", "suspended", "revoked"] as const;

export type PassState = (typeof PASS_STATES)[number];

export interface Pass {
  id: string;
  communityId: string;
  passDefinitionId: string;
  /** Holder: the community Member the Pass was issued to. */
  memberId: string;
  /** Issuer: the community Member (admin) who issued the Pass. */
  issuedByMemberId: string;
  state: PassState;
  issuedAt: Date;
  /**
   * Start of the validity interval. `validFrom <= now < expiresAt`
   * defines temporal validity; `expiresAt = null` means no scheduled
   * expiration.
   */
  validFrom: Date;
  expiresAt: Date | null;
  /** Set when the Pass transitions to `revoked`; terminal. */
  revokedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Deterministic Pass validity evaluation result. `reason` is null iff
 * `valid` is true.
 */
export type PassValidityReason =
  | "NOT_YET_VALID"
  | "EXPIRED"
  | "SUSPENDED"
  | "REVOKED"
  | "MEMBERSHIP_INACTIVE"
  | "UNKNOWN_STATE";

export interface PassValidity {
  valid: boolean;
  reason: PassValidityReason | null;
}
