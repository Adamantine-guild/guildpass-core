import { AppError } from "../../errors/app-error.js";
import type { PassDefinitionState, PassState } from "./types.js";

/**
 * Authoritative Pass lifecycles.
 *
 * PassDefinition: `active` permits new issuance; `inactive` blocks new
 * issuance but never revokes or invalidates already-issued Passes.
 * Both directions are supported — reactivation is safe because
 * issuance-time validity was already fixed.
 *
 *   active   → inactive
 *   inactive → active
 *
 * Issued Pass: persisted states `active`, `suspended`, `revoked`.
 * `issued → active` is not a persisted state: issuance creates an
 * `active` Pass whose temporal validity is derived from `validFrom` /
 * `expiresAt` (a future `validFrom` is a scheduled credential, not a
 * separate state). `expired` is likewise derived, never persisted.
 *
 *   active    → suspended | revoked
 *   suspended → active | revoked
 *   revoked   → (terminal — no outgoing transitions)
 *
 * Revocation is terminal for an individual credential: a replacement
 * Pass receives a new identifier rather than rewriting history.
 * Unknown states and unsupported transitions are rejected; identical
 * state writes are idempotent no-ops.
 */

const DEFINITION_TRANSITIONS: Readonly<
  Record<PassDefinitionState, readonly PassDefinitionState[]>
> = {
  active: ["inactive"],
  inactive: ["active"]
};

const PASS_TRANSITIONS: Readonly<Record<PassState, readonly PassState[]>> = {
  active: ["suspended", "revoked"],
  suspended: ["active", "revoked"],
  revoked: []
};

export const PASS_DEFINITION_STATES: readonly PassDefinitionState[] = [
  "active",
  "inactive"
];

export const PASS_STATES: readonly PassState[] = [
  "active",
  "suspended",
  "revoked"
];

export function isPassDefinitionState(
  value: unknown
): value is PassDefinitionState {
  return (
    typeof value === "string" &&
    (PASS_DEFINITION_STATES as readonly string[]).includes(value)
  );
}

export function isPassState(value: unknown): value is PassState {
  return (
    typeof value === "string" &&
    (PASS_STATES as readonly string[]).includes(value)
  );
}

export function canTransitionPassDefinition(
  from: PassDefinitionState,
  to: PassDefinitionState
): boolean {
  return DEFINITION_TRANSITIONS[from].includes(to);
}

export function canTransitionPass(from: PassState, to: PassState): boolean {
  return PASS_TRANSITIONS[from].includes(to);
}

/** Throws CONFLICT when the definition transition is not permitted. */
export function assertPassDefinitionTransition(
  from: PassDefinitionState,
  to: PassDefinitionState
): void {
  if (from === to) return;
  if (!canTransitionPassDefinition(from, to)) {
    throw new AppError(
      "CONFLICT",
      `Pass definition cannot transition from "${from}" to "${to}".`
    );
  }
}

/** Throws CONFLICT when the Pass transition is not permitted. */
export function assertPassTransition(from: PassState, to: PassState): void {
  if (from === to) return;
  if (!canTransitionPass(from, to)) {
    throw new AppError(
      "CONFLICT",
      `Pass cannot transition from "${from}" to "${to}".`
    );
  }
}
