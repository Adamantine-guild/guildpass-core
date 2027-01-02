import { AppError } from "../../errors/app-error.js";
import type { MembershipState } from "./types.js";

/**
 * Authoritative membership lifecycle state machine.
 *
 * Persisted states: `active`, `suspended`, `revoked`. `expiresAt` is
 * deliberately NOT a state — it is an orthogonal instant after which an
 * `active` membership grants nothing (AuthorisationService already
 * enforces this). This keeps "expired" out of the persisted vocabulary.
 *
 * Allowed transitions:
 *   (create)  → active
 *   active    → suspended | revoked
 *   suspended → active | revoked
 *   revoked   → active        (reactivation is allowed: revocation is a
 *                             lifecycle state, not an identity ban —
 *                             irreversible bans are a future concern)
 *
 * Unknown states and unsupported transitions are rejected. A Member
 * without a Membership record has NO membership — callers must not
 * treat it as active.
 */

const TRANSITIONS: Readonly<Record<MembershipState, readonly MembershipState[]>> = {
  active: ["suspended", "revoked"],
  suspended: ["active", "revoked"],
  revoked: ["active"]
};

export const MEMBERSHIP_STATES: readonly MembershipState[] = [
  "active",
  "suspended",
  "revoked"
];

export function isMembershipState(value: unknown): value is MembershipState {
  return (
    typeof value === "string" &&
    (MEMBERSHIP_STATES as readonly string[]).includes(value)
  );
}

export function canTransitionMembership(
  from: MembershipState,
  to: MembershipState
): boolean {
  return TRANSITIONS[from].includes(to);
}

/** Throws CONFLICT when the transition is not permitted. */
export function assertMembershipTransition(
  from: MembershipState,
  to: MembershipState
): void {
  if (from === to) {
    // Idempotent same-state writes are allowed only for `active`
    // re-assertion with an expiresAt change; handled by callers that
    // need it — here a same-state transition is simply a no-op allow.
    return;
  }
  if (!canTransitionMembership(from, to)) {
    throw new AppError(
      "CONFLICT",
      `Membership cannot transition from "${from}" to "${to}".`
    );
  }
}
