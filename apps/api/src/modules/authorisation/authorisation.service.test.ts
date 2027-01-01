import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { AppError } from "../../errors/app-error.js";
import { AuthorisationService } from "./authorisation.service.js";
import type {
  AuthorisationRepository,
  CommunityAccessContext
} from "./authorisation.repository.js";
import type { AuthenticatedPrincipal } from "../auth/types.js";

const principal: AuthenticatedPrincipal = {
  walletId: "wallet-1",
  accountAddress: "G" + "A".repeat(55),
  network: "Test SDF Network ; September 2015",
  sessionId: "session-1"
};

const COMMUNITY = "community-1";

class FakeAuthorisationRepository implements AuthorisationRepository {
  context: CommunityAccessContext = {
    communityExists: true,
    member: null
  };
  async getAccessContext() {
    return this.context;
  }
}

function memberWith(
  permissions: string[],
  membership: { state: string; expiresAt: Date | null } | null = {
    state: "active",
    expiresAt: null
  }
): CommunityAccessContext {
  return {
    communityExists: true,
    member: { memberId: "member-1", permissions, membership }
  };
}

describe("AuthorisationService", () => {
  it("denies when the community does not exist", async () => {
    const repo = new FakeAuthorisationRepository();
    repo.context = { communityExists: false, member: null };
    const service = new AuthorisationService(repo);
    const decision = await service.authorize(principal, COMMUNITY, "community:read");
    assert.equal(decision.allowed, false);
    assert.equal(decision.reason, "community_not_found");
  });

  it("denies an authenticated wallet with no membership", async () => {
    const repo = new FakeAuthorisationRepository();
    repo.context = { communityExists: true, member: null };
    const service = new AuthorisationService(repo);
    const decision = await service.authorize(principal, COMMUNITY, "community:read");
    assert.equal(decision.allowed, false);
    assert.equal(decision.reason, "not_a_member");
  });

  it("denies when there is no membership record", async () => {
    const repo = new FakeAuthorisationRepository();
    repo.context = memberWith(["community:read"], null);
    const service = new AuthorisationService(repo);
    const decision = await service.authorize(principal, COMMUNITY, "community:read");
    assert.equal(decision.allowed, false);
    assert.equal(decision.reason, "membership_inactive");
  });

  it("denies non-active membership states", async () => {
    for (const state of ["suspended", "banned", "pending", "left"]) {
      const repo = new FakeAuthorisationRepository();
      repo.context = memberWith(["community:read"], { state, expiresAt: null });
      const service = new AuthorisationService(repo);
      const decision = await service.authorize(principal, COMMUNITY, "community:read");
      assert.equal(decision.allowed, false, state);
      assert.equal(decision.reason, "membership_inactive", state);
    }
  });

  it("denies expired memberships", async () => {
    const repo = new FakeAuthorisationRepository();
    repo.context = memberWith(["community:read"], {
      state: "active",
      expiresAt: new Date(Date.now() - 1000)
    });
    const service = new AuthorisationService(repo);
    const decision = await service.authorize(principal, COMMUNITY, "community:read");
    assert.equal(decision.allowed, false);
    assert.equal(decision.reason, "membership_expired");
  });

  it("allows an active member holding the permission", async () => {
    const repo = new FakeAuthorisationRepository();
    repo.context = memberWith(["community:read", "members:read"]);
    const service = new AuthorisationService(repo);
    const decision = await service.authorize(principal, COMMUNITY, "community:read");
    assert.equal(decision.allowed, true);
    assert.equal(decision.reason, null);
    assert.deepEqual(decision.permissions, ["community:read", "members:read"]);
  });

  it("denies an active member lacking the permission", async () => {
    const repo = new FakeAuthorisationRepository();
    repo.context = memberWith(["community:read"]);
    const service = new AuthorisationService(repo);
    const decision = await service.authorize(principal, COMMUNITY, "roles:manage");
    assert.equal(decision.allowed, false);
    assert.equal(decision.reason, "missing_permission");
  });

  it("denies unknown permissions even for privileged members", async () => {
    const repo = new FakeAuthorisationRepository();
    repo.context = memberWith(["community:read", "members:manage", "roles:manage"]);
    const service = new AuthorisationService(repo);
    const decision = await service.authorize(principal, COMMUNITY, "admin:everything");
    assert.equal(decision.allowed, false);
    assert.equal(decision.reason, "unknown_permission");
  });

  it("ignores unrecognised persisted permission strings", async () => {
    const repo = new FakeAuthorisationRepository();
    repo.context = memberWith(["superuser", "community:read", "???"]);
    const service = new AuthorisationService(repo);
    const decision = await service.authorize(principal, COMMUNITY, "community:read");
    assert.equal(decision.allowed, true);
    assert.deepEqual(decision.permissions, ["community:read"]);
  });

  it("evaluates membership expiry against the injected clock", async () => {
    const repo = new FakeAuthorisationRepository();
    repo.context = memberWith(["community:read"], {
      state: "active",
      expiresAt: new Date("2030-01-01T00:00:00Z")
    });
    const service = new AuthorisationService(repo, {
      now: () => new Date("2029-06-01T00:00:00Z")
    });
    const ok = await service.authorize(principal, COMMUNITY, "community:read");
    assert.equal(ok.allowed, true);

    const expired = new AuthorisationService(repo, {
      now: () => new Date("2030-06-01T00:00:00Z")
    });
    const denied = await expired.authorize(principal, COMMUNITY, "community:read");
    assert.equal(denied.allowed, false);
    assert.equal(denied.reason, "membership_expired");
  });

  it("rejects empty identifiers", async () => {
    const repo = new FakeAuthorisationRepository();
    const service = new AuthorisationService(repo);
    await assert.rejects(
      service.authorize(principal, "", "community:read"),
      (e: unknown) => e instanceof AppError && e.code === "VALIDATION_FAILED"
    );
    await assert.rejects(
      service.authorize(principal, COMMUNITY, ""),
      (e: unknown) => e instanceof AppError && e.code === "VALIDATION_FAILED"
    );
  });
});
