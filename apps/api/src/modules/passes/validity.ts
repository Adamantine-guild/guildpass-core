import type { PassValidity, PassValidityReason } from "./types.js";

/**
 * Deterministic Pass validity evaluation — the reusable primitive
 * Phase 08 Access evaluation will consume.
 *
 * Inputs are the persisted Pass state and validity interval, the
 * evaluation instant, and the holder's Membership state/expiry where
 * required. No Fastify, no Prisma, no blockchain, no external policy.
 *
 * Evaluation order (first match wins):
 *   1. unknown persisted state        → UNKNOWN_STATE (fail closed)
 *   2. state = revoked                → REVOKED
 *   3. state = suspended              → SUSPENDED
 *   4. now < validFrom                → NOT_YET_VALID
 *   5. expiresAt <= now               → EXPIRED   (expiresAt=null never expires)
 *   6. membership missing/inactive/expired → MEMBERSHIP_INACTIVE
 *   7. otherwise                      → valid
 *
 * Membership is evaluated independently of the Pass lifecycle: a
 * suspended or expired Membership makes an otherwise valid Pass
 * operationally unusable WITHOUT rewriting the credential; restoring
 * the Membership restores usability subject to the Pass's own state
 * and interval. A revoked Pass stays revoked regardless.
 */
export interface PassValidityInput {
  state: string;
  validFrom: Date;
  expiresAt: Date | null;
  /** Evaluation instant — callers inject a clock. */
  now: Date;
  /** Holder membership context; null means no membership record. */
  membership: { state: string; expiresAt: Date | null } | null;
}

const PASS_STATES = new Set(["active", "suspended", "revoked"]);

export function evaluatePassValidity(input: PassValidityInput): PassValidity {
  const invalid = (reason: PassValidityReason): PassValidity => ({
    valid: false,
    reason
  });

  if (!PASS_STATES.has(input.state)) {
    return invalid("UNKNOWN_STATE");
  }
  if (input.state === "revoked") {
    return invalid("REVOKED");
  }
  if (input.state === "suspended") {
    return invalid("SUSPENDED");
  }
  if (input.validFrom.getTime() > input.now.getTime()) {
    return invalid("NOT_YET_VALID");
  }
  if (
    input.expiresAt !== null &&
    input.expiresAt.getTime() <= input.now.getTime()
  ) {
    return invalid("EXPIRED");
  }

  const membership = input.membership;
  if (
    !membership ||
    membership.state !== "active" ||
    (membership.expiresAt !== null &&
      membership.expiresAt.getTime() <= input.now.getTime())
  ) {
    return invalid("MEMBERSHIP_INACTIVE");
  }

  return { valid: true, reason: null };
}
