import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { evaluatePassValidity } from "./validity.js";
import type { PassValidityInput } from "./validity.js";

const NOW = new Date("2027-01-02T12:00:00.000Z");
const PAST = new Date("2027-01-01T00:00:00.000Z");
const FUTURE = new Date("2027-02-01T00:00:00.000Z");

const ACTIVE_MEMBERSHIP = { state: "active", expiresAt: null };

function input(overrides: Partial<PassValidityInput> = {}): PassValidityInput {
  return {
    state: "active",
    validFrom: PAST,
    expiresAt: null,
    now: NOW,
    membership: ACTIVE_MEMBERSHIP,
    ...overrides
  };
}

describe("evaluatePassValidity", () => {
  it("is valid for an active, in-window Pass with active membership", () => {
    assert.deepEqual(evaluatePassValidity(input()), {
      valid: true,
      reason: null
    });
  });

  it("is valid at the exact validFrom boundary and invalid one tick before", () => {
    assert.equal(
      evaluatePassValidity(input({ validFrom: NOW })).valid,
      true
    );
    const before = new Date(NOW.getTime() - 1);
    assert.deepEqual(
      evaluatePassValidity(input({ now: before, validFrom: NOW })),
      { valid: false, reason: "NOT_YET_VALID" }
    );
  });

  it("expires exactly at expiresAt (exclusive upper bound)", () => {
    const expiresAt = new Date(NOW.getTime() + 1000);
    assert.equal(
      evaluatePassValidity(input({ expiresAt })).valid,
      true
    );
    assert.deepEqual(
      evaluatePassValidity(
        input({ expiresAt, now: new Date(expiresAt.getTime()) })
      ),
      { valid: false, reason: "EXPIRED" }
    );
  });

  it("never expires when expiresAt is null", () => {
    const far = new Date("2100-01-01T00:00:00.000Z");
    assert.equal(
      evaluatePassValidity(input({ now: far, expiresAt: null })).valid,
      true
    );
  });

  it("reports NOT_YET_VALID for scheduled credentials", () => {
    assert.deepEqual(
      evaluatePassValidity(input({ validFrom: FUTURE })),
      { valid: false, reason: "NOT_YET_VALID" }
    );
  });

  it("reports SUSPENDED and REVOKED regardless of the interval", () => {
    assert.deepEqual(evaluatePassValidity(input({ state: "suspended" })), {
      valid: false,
      reason: "SUSPENDED"
    });
    assert.deepEqual(evaluatePassValidity(input({ state: "revoked" })), {
      valid: false,
      reason: "REVOKED"
    });
  });

  it("fails closed on unknown persisted states", () => {
    assert.deepEqual(evaluatePassValidity(input({ state: "expired" })), {
      valid: false,
      reason: "UNKNOWN_STATE"
    });
    assert.deepEqual(evaluatePassValidity(input({ state: "pending" })), {
      valid: false,
      reason: "UNKNOWN_STATE"
    });
  });

  it("reports MEMBERSHIP_INACTIVE for missing, suspended, revoked or expired memberships", () => {
    assert.deepEqual(evaluatePassValidity(input({ membership: null })), {
      valid: false,
      reason: "MEMBERSHIP_INACTIVE"
    });
    for (const state of ["suspended", "revoked"]) {
      assert.deepEqual(
        evaluatePassValidity(input({ membership: { state, expiresAt: null } })),
        { valid: false, reason: "MEMBERSHIP_INACTIVE" }
      );
    }
    assert.deepEqual(
      evaluatePassValidity(
        input({
          membership: { state: "active", expiresAt: new Date(NOW.getTime() - 1) }
        })
      ),
      { valid: false, reason: "MEMBERSHIP_INACTIVE" }
    );
  });

  it("membership restoration restores validity without rewriting the Pass", () => {
    const suspended = { state: "suspended", expiresAt: null };
    assert.equal(
      evaluatePassValidity(input({ membership: suspended })).valid,
      false
    );
    assert.equal(
      evaluatePassValidity(input({ membership: ACTIVE_MEMBERSHIP })).valid,
      true
    );
  });

  it("revoked Pass stays invalid even with a restored membership", () => {
    assert.deepEqual(
      evaluatePassValidity(input({ state: "revoked" })),
      { valid: false, reason: "REVOKED" }
    );
  });
});
