import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  assertMembershipTransition,
  canTransitionMembership,
  isMembershipState
} from "./lifecycle.js";
import { AppError } from "../../errors/app-error.js";

describe("membership lifecycle", () => {
  it("recognises exactly the MVP states", () => {
    assert.equal(isMembershipState("active"), true);
    assert.equal(isMembershipState("suspended"), true);
    assert.equal(isMembershipState("revoked"), true);
    assert.equal(isMembershipState("expired"), false);
    assert.equal(isMembershipState("pending"), false);
    assert.equal(isMembershipState(""), false);
    assert.equal(isMembershipState(42), false);
    assert.equal(isMembershipState(null), false);
  });

  it("permits the documented transitions", () => {
    assert.equal(canTransitionMembership("active", "suspended"), true);
    assert.equal(canTransitionMembership("active", "revoked"), true);
    assert.equal(canTransitionMembership("suspended", "active"), true);
    assert.equal(canTransitionMembership("suspended", "revoked"), true);
    assert.equal(canTransitionMembership("revoked", "active"), true);
  });

  it("rejects unsupported transitions", () => {
    assert.equal(canTransitionMembership("active", "active"), false);
    assert.equal(canTransitionMembership("suspended", "suspended"), false);
    assert.equal(canTransitionMembership("revoked", "suspended"), false);
    assert.equal(canTransitionMembership("revoked", "revoked"), false);
  });

  it("assertMembershipTransition allows same-state no-ops", () => {
    // Same-state writes are idempotent (e.g. expiresAt-only updates).
    assert.doesNotThrow(() =>
      assertMembershipTransition("active", "active")
    );
    assert.doesNotThrow(() =>
      assertMembershipTransition("revoked", "revoked")
    );
  });

  it("throws CONFLICT for unsupported transitions", () => {
    assert.throws(
      () => assertMembershipTransition("revoked", "suspended"),
      (e: unknown) => e instanceof AppError && e.code === "CONFLICT"
    );
  });
});
