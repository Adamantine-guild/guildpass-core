import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  assertPassDefinitionTransition,
  assertPassTransition,
  canTransitionPass,
  canTransitionPassDefinition,
  isPassDefinitionState,
  isPassState
} from "./lifecycle.js";
import { AppError } from "../../errors/app-error.js";

describe("PassDefinition lifecycle", () => {
  it("allows active -> inactive and inactive -> active", () => {
    assert.equal(canTransitionPassDefinition("active", "inactive"), true);
    assert.equal(canTransitionPassDefinition("inactive", "active"), true);
  });

  it("treats identical state writes as idempotent no-ops", () => {
    assert.doesNotThrow(() =>
      assertPassDefinitionTransition("active", "active")
    );
    assert.doesNotThrow(() =>
      assertPassDefinitionTransition("inactive", "inactive")
    );
  });

  it("rejects unknown states", () => {
    assert.equal(isPassDefinitionState("draft"), false);
    assert.equal(isPassDefinitionState("revoked"), false);
    assert.equal(isPassState("pending"), false);
    assert.equal(isPassState("expired"), false);
  });
});

describe("Pass lifecycle", () => {
  it("allows active -> suspended|revoked and suspended -> active|revoked", () => {
    assert.equal(canTransitionPass("active", "suspended"), true);
    assert.equal(canTransitionPass("active", "revoked"), true);
    assert.equal(canTransitionPass("suspended", "active"), true);
    assert.equal(canTransitionPass("suspended", "revoked"), true);
  });

  it("makes revocation terminal", () => {
    assert.equal(canTransitionPass("revoked", "active"), false);
    assert.equal(canTransitionPass("revoked", "suspended"), false);
    assert.throws(
      () => assertPassTransition("revoked", "active"),
      (e: unknown) => e instanceof AppError && e.code === "CONFLICT"
    );
  });

  it("treats identical state writes as idempotent no-ops", () => {
    assert.doesNotThrow(() => assertPassTransition("revoked", "revoked"));
    assert.doesNotThrow(() => assertPassTransition("active", "active"));
  });

  it("recognises the persisted state vocabulary", () => {
    assert.equal(isPassState("active"), true);
    assert.equal(isPassState("suspended"), true);
    assert.equal(isPassState("revoked"), true);
  });
});
