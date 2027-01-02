import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Networks } from "@stellar/stellar-sdk";
import { PassDefinitionService } from "./pass-definition.service.js";
import { PassService } from "./pass.service.js";
import { AuthorisationService } from "../authorisation/authorisation.service.js";
import { AppError } from "../../errors/app-error.js";
import { COMMUNITY_PERMISSIONS } from "../authorisation/permissions.js";
import type { AuthenticatedPrincipal } from "../auth/types.js";
import type { CommunityAccessContext } from "../authorisation/authorisation.repository.js";
import { TEST_CLIENT_KEYPAIR, TEST_OTHER_KEYPAIR } from "../../testing/stellar.js";
import {
  FakeAuthorisationRepository,
  InMemoryMemberRepository,
  InMemoryPassDefinitionRepository,
  InMemoryPassRepository,
  InlinePassUnitOfWork
} from "../../testing/memory-repositories.js";

const COMMUNITY = "comm-1";
const NOW = new Date("2027-01-02T12:00:00.000Z");
const ALL_PERMS = [...COMMUNITY_PERMISSIONS];
const MANAGE_ONLY = ["passes:manage"];
const READ_ONLY = ["passes:read"];

function principalFor(walletId: string): AuthenticatedPrincipal {
  return {
    walletId,
    accountAddress: TEST_CLIENT_KEYPAIR.publicKey(),
    network: Networks.TESTNET,
    sessionId: "test-session"
  };
}

function memberContext(
  memberId: string,
  permissions: string[],
  membership: { state: string; expiresAt: Date | null } = {
    state: "active",
    expiresAt: null
  }
): CommunityAccessContext {
  return {
    communityExists: true,
    member: { memberId, permissions, membership }
  };
}

function fixture(now: Date = NOW) {
  const authzRepo = new FakeAuthorisationRepository();
  const members = new InMemoryMemberRepository();
  const passDefinitions = new InMemoryPassDefinitionRepository();
  const passes = new InMemoryPassRepository();
  passes.linkMembers(members);
  const uow = new InlinePassUnitOfWork(
    authzRepo,
    members,
    passDefinitions,
    passes
  );
  const authorisation = new AuthorisationService(authzRepo);
  return {
    authzRepo,
    members,
    passDefinitions,
    passes,
    definitionService: new PassDefinitionService(
      passDefinitions,
      uow,
      authorisation
    ),
    passService: new PassService(passes, uow, authorisation, {
      now: () => now
    })
  };
}

type Fx = ReturnType<typeof fixture>;

/** Seeds a member record plus its authorisation context. */
async function seedMember(
  fx: Fx,
  walletId: string,
  options: {
    permissions?: string[];
    membershipState?: string;
    membershipExpiresAt?: Date | null;
    communityId?: string;
  } = {}
) {
  const communityId = options.communityId ?? COMMUNITY;
  const member = await fx.members.createWithMembership({
    communityId,
    walletId
  });
  const state = options.membershipState ?? "active";
  const expiresAt = options.membershipExpiresAt ?? null;
  if (state !== "active" || expiresAt !== null) {
    await fx.members.updateMembership(communityId, member.id, {
      state: state as "active" | "suspended" | "revoked",
      expiresAt
    });
  }
  fx.authzRepo.set(
    communityId,
    walletId,
    memberContext(member.id, options.permissions ?? [], {
      state,
      expiresAt
    })
  );
  return member;
}

/** Community with an admin (all permissions) and a plain member. */
async function seedCommunity(fx: Fx) {
  const admin = await seedMember(fx, "w-admin", {
    permissions: ALL_PERMS
  });
  const holder = await seedMember(fx, "w-holder", { permissions: [] });
  return { admin, holder, adminPrincipal: principalFor("w-admin") };
}

async function seedDefinition(
  fx: Fx,
  adminPrincipal: AuthenticatedPrincipal,
  input: Record<string, unknown> = { name: "Premium" }
) {
  return fx.definitionService.create(adminPrincipal, COMMUNITY, input);
}

async function issuePass(
  fx: Fx,
  adminPrincipal: AuthenticatedPrincipal,
  memberId: string,
  definitionId: string,
  input: Record<string, unknown> = {}
) {
  return fx.passService.issue(adminPrincipal, COMMUNITY, {
    passDefinitionId: definitionId,
    memberId,
    ...input
  });
}

// --- PassDefinitionService ---------------------------------------------------

describe("PassDefinitionService.create", () => {
  it("creates a valid definition", async () => {
    const fx = fixture();
    const { adminPrincipal } = await seedCommunity(fx);
    const d = await seedDefinition(fx, adminPrincipal, {
      name: "Premium Member",
      description: "Premium credential",
      defaultValiditySeconds: 2_592_000
    });
    assert.equal(d.communityId, COMMUNITY);
    assert.equal(d.state, "active");
    assert.equal(d.defaultValiditySeconds, 2_592_000);
  });

  it("rejects invalid names and descriptions", async () => {
    const fx = fixture();
    const { adminPrincipal } = await seedCommunity(fx);
    for (const name of ["", "   ", "x".repeat(121), 42, null]) {
      await assert.rejects(
        seedDefinition(fx, adminPrincipal, { name }),
        (e: unknown) => e instanceof AppError && e.code === "VALIDATION_FAILED"
      );
    }
    await assert.rejects(
      seedDefinition(fx, adminPrincipal, {
        name: "Ok",
        description: "x".repeat(501)
      }),
      (e: unknown) => e instanceof AppError && e.code === "VALIDATION_FAILED"
    );
  });

  it("rejects invalid default validity configuration", async () => {
    const fx = fixture();
    const { adminPrincipal } = await seedCommunity(fx);
    for (const v of [0, -5, 1.5, "3600", 315_360_001]) {
      await assert.rejects(
        seedDefinition(fx, adminPrincipal, {
          name: `d-${String(v)}`,
          defaultValiditySeconds: v
        }),
        (e: unknown) => e instanceof AppError && e.code === "VALIDATION_FAILED"
      );
    }
    // Boundary values and explicit null are accepted.
    const ok = await seedDefinition(fx, adminPrincipal, {
      name: "bounded",
      defaultValiditySeconds: 60
    });
    assert.equal(ok.defaultValiditySeconds, 60);
  });

  it("rejects duplicate names per community", async () => {
    const fx = fixture();
    const { adminPrincipal } = await seedCommunity(fx);
    await seedDefinition(fx, adminPrincipal, { name: "Premium" });
    await assert.rejects(
      seedDefinition(fx, adminPrincipal, { name: "Premium" }),
      (e: unknown) => e instanceof AppError && e.code === "CONFLICT"
    );
  });

  it("rejects unknown request fields", async () => {
    const fx = fixture();
    const { adminPrincipal } = await seedCommunity(fx);
    await assert.rejects(
      seedDefinition(fx, adminPrincipal, {
        name: "X",
        permissions: ["community:update"]
      }),
      (e: unknown) => e instanceof AppError && e.code === "VALIDATION_FAILED"
    );
  });

  it("conceals creation without passes:manage", async () => {
    const fx = fixture();
    await seedMember(fx, "w-nobody", { permissions: READ_ONLY });
    await assert.rejects(
      fx.definitionService.create(principalFor("w-nobody"), COMMUNITY, {
        name: "Nope"
      }),
      (e: unknown) => e instanceof AppError && e.code === "RESOURCE_NOT_FOUND"
    );
  });
});

describe("PassDefinitionService.update", () => {
  it("updates fields and toggles state both directions", async () => {
    const fx = fixture();
    const { adminPrincipal } = await seedCommunity(fx);
    const d = await seedDefinition(fx, adminPrincipal);

    const renamed = await fx.definitionService.update(
      adminPrincipal,
      COMMUNITY,
      d.id,
      { name: "Renamed", description: null, defaultValiditySeconds: 3600 }
    );
    assert.equal(renamed.name, "Renamed");
    assert.equal(renamed.defaultValiditySeconds, 3600);

    const off = await fx.definitionService.update(
      adminPrincipal,
      COMMUNITY,
      d.id,
      { state: "inactive" }
    );
    assert.equal(off.state, "inactive");
    const on = await fx.definitionService.update(
      adminPrincipal,
      COMMUNITY,
      d.id,
      { state: "active" }
    );
    assert.equal(on.state, "active");
  });

  it("rejects invalid state values and empty patches", async () => {
    const fx = fixture();
    const { adminPrincipal } = await seedCommunity(fx);
    const d = await seedDefinition(fx, adminPrincipal);
    await assert.rejects(
      fx.definitionService.update(adminPrincipal, COMMUNITY, d.id, {
        state: "revoked"
      }),
      (e: unknown) => e instanceof AppError && e.code === "VALIDATION_FAILED"
    );
    await assert.rejects(
      fx.definitionService.update(adminPrincipal, COMMUNITY, d.id, {}),
      (e: unknown) => e instanceof AppError && e.code === "VALIDATION_FAILED"
    );
  });

  it("enforces community isolation", async () => {
    const fx = fixture();
    const { adminPrincipal } = await seedCommunity(fx);
    const d = await seedDefinition(fx, adminPrincipal);
    await assert.rejects(
      fx.definitionService.getById(adminPrincipal, "comm-other", d.id),
      (e: unknown) => e instanceof AppError && e.code === "RESOURCE_NOT_FOUND"
    );
    // Listing a community the caller cannot access is concealed too.
    await assert.rejects(
      fx.definitionService.list(adminPrincipal, "comm-other", {}),
      (e: unknown) => e instanceof AppError && e.code === "RESOURCE_NOT_FOUND"
    );
    // A member of the other community sees none of comm-1's definitions.
    await seedMember(fx, "w-other-admin", {
      permissions: READ_ONLY,
      communityId: "comm-other"
    });
    const otherPage = await fx.definitionService.list(
      principalFor("w-other-admin"),
      "comm-other",
      {}
    );
    assert.equal(otherPage.items.length, 0);
  });
});

// --- PassService.issue ---------------------------------------------------------

describe("PassService.issue", () => {
  it("issues a pass with issuer identity from the principal", async () => {
    const fx = fixture();
    const { admin, holder, adminPrincipal } = await seedCommunity(fx);
    const d = await seedDefinition(fx, adminPrincipal, {
      name: "Premium",
      defaultValiditySeconds: 3600
    });

    const pass = await issuePass(fx, adminPrincipal, holder.id, d.id);

    assert.equal(pass.communityId, COMMUNITY);
    assert.equal(pass.passDefinitionId, d.id);
    assert.equal(pass.memberId, holder.id);
    assert.equal(pass.issuedByMemberId, admin.id);
    assert.equal(pass.state, "active");
    assert.equal(pass.issuedAt.getTime(), NOW.getTime());
    assert.equal(pass.validFrom.getTime(), NOW.getTime());
    // Definition default applied: validFrom + 3600s.
    assert.equal(
      pass.expiresAt?.getTime(),
      NOW.getTime() + 3600 * 1000
    );
    assert.equal(pass.revokedAt, null);
    assert.deepEqual(pass.validity, { valid: true, reason: null });
  });

  it("supports explicit validFrom, expiresAt and non-expiring overrides", async () => {
    const fx = fixture();
    const { holder, adminPrincipal } = await seedCommunity(fx);
    const d = await seedDefinition(fx, adminPrincipal, {
      name: "D",
      defaultValiditySeconds: 3600
    });

    const future = new Date(NOW.getTime() + 86_400_000);
    const scheduled = await issuePass(fx, adminPrincipal, holder.id, d.id, {
      validFrom: future.toISOString()
    });
    assert.equal(scheduled.validFrom.getTime(), future.getTime());
    assert.equal(
      scheduled.expiresAt?.getTime(),
      future.getTime() + 3600 * 1000
    );
    assert.deepEqual(scheduled.validity, {
      valid: false,
      reason: "NOT_YET_VALID"
    });

    // Explicit expiresAt overrides the definition default.
    const other = await seedMember(fx, "w-holder-2", { permissions: [] });
    const explicit = await issuePass(
      fx,
      adminPrincipal,
      other.id,
      d.id,
      { expiresAt: new Date(NOW.getTime() + 5000).toISOString() }
    );
    assert.equal(explicit.expiresAt?.getTime(), NOW.getTime() + 5000);

    // Explicit null forces non-expiring even with a definition default.
    const third = await seedMember(fx, "w-holder-3", { permissions: [] });
    const forever = await issuePass(
      fx,
      adminPrincipal,
      third.id,
      d.id,
      { expiresAt: null }
    );
    assert.equal(forever.expiresAt, null);
  });

  it("rejects issuance against an inactive definition", async () => {
    const fx = fixture();
    const { holder, adminPrincipal } = await seedCommunity(fx);
    const d = await seedDefinition(fx, adminPrincipal);
    await fx.definitionService.update(adminPrincipal, COMMUNITY, d.id, {
      state: "inactive"
    });
    await assert.rejects(
      issuePass(fx, adminPrincipal, holder.id, d.id),
      (e: unknown) => e instanceof AppError && e.code === "CONFLICT"
    );
    // Deactivation does not affect already-issued passes.
    const d2holder = await seedMember(fx, "w-h2", { permissions: [] });
    const d2 = await seedDefinition(fx, adminPrincipal, { name: "D2" });
    const live = await issuePass(fx, adminPrincipal, d2holder.id, d2.id);
    await fx.definitionService.update(adminPrincipal, COMMUNITY, d2.id, {
      state: "inactive"
    });
    const fetched = await fx.passService.getById(
      adminPrincipal,
      COMMUNITY,
      live.id
    );
    assert.equal(fetched.state, "active");
    assert.equal(fetched.validity.valid, true);
  });

  it("rejects missing members, definitions and ineligible memberships", async () => {
    const fx = fixture();
    const { holder, adminPrincipal } = await seedCommunity(fx);
    const d = await seedDefinition(fx, adminPrincipal);

    await assert.rejects(
      issuePass(fx, adminPrincipal, "member-missing", d.id),
      (e: unknown) => e instanceof AppError && e.code === "RESOURCE_NOT_FOUND"
    );
    await assert.rejects(
      issuePass(fx, adminPrincipal, holder.id, "def-missing"),
      (e: unknown) => e instanceof AppError && e.code === "RESOURCE_NOT_FOUND"
    );

    for (const options of [
      { membershipState: "suspended" },
      { membershipState: "revoked" },
      { membershipExpiresAt: new Date(NOW.getTime() - 1000) }
    ]) {
      const ineligible = await seedMember(
        fx,
        `w-inel-${options.membershipState ?? "expired"}`,
        options
      );
      await assert.rejects(
        issuePass(fx, adminPrincipal, ineligible.id, d.id),
        (e: unknown) => e instanceof AppError && e.code === "CONFLICT"
      );
    }
  });

  it("rejects cross-community member and definition references", async () => {
    const fx = fixture();
    const { adminPrincipal } = await seedCommunity(fx);
    const d = await seedDefinition(fx, adminPrincipal);
    const foreign = await seedMember(fx, "w-foreign", {
      permissions: [],
      communityId: "comm-other"
    });
    await assert.rejects(
      issuePass(fx, adminPrincipal, foreign.id, d.id),
      (e: unknown) => e instanceof AppError && e.code === "RESOURCE_NOT_FOUND"
    );
    // A definition belonging to another community (seeded directly).
    const direct = await fx.passDefinitions.create({
      communityId: "comm-other",
      name: "Foreign",
      description: null,
      defaultValiditySeconds: null
    });
    const holder = await seedMember(fx, "w-h4", { permissions: [] });
    await assert.rejects(
      issuePass(fx, adminPrincipal, holder.id, direct.id),
      (e: unknown) => e instanceof AppError && e.code === "RESOURCE_NOT_FOUND"
    );
  });

  it("enforces the duplicate policy: one live pass per member+definition", async () => {
    const fx = fixture();
    const { holder, adminPrincipal } = await seedCommunity(fx);
    const d = await seedDefinition(fx, adminPrincipal);

    const first = await issuePass(fx, adminPrincipal, holder.id, d.id);
    await assert.rejects(
      issuePass(fx, adminPrincipal, holder.id, d.id),
      (e: unknown) => e instanceof AppError && e.code === "CONFLICT"
    );

    // Revocation frees re-issuance with a NEW identifier.
    await fx.passService.setState(adminPrincipal, COMMUNITY, first.id, {
      state: "revoked"
    });
    const second = await issuePass(fx, adminPrincipal, holder.id, d.id);
    assert.notEqual(second.id, first.id);

    // A suspended pass still blocks.
    await fx.passService.setState(adminPrincipal, COMMUNITY, second.id, {
      state: "suspended"
    });
    await assert.rejects(
      issuePass(fx, adminPrincipal, holder.id, d.id),
      (e: unknown) => e instanceof AppError && e.code === "CONFLICT"
    );
    await fx.passService.setState(adminPrincipal, COMMUNITY, second.id, {
      state: "revoked"
    });

    // An expired pass does not block renewal: issue one that expires
    // 1s after the fixture clock, then verify the duplicate check at a
    // later instant no longer sees it as live.
    const third = await issuePass(fx, adminPrincipal, holder.id, d.id, {
      expiresAt: new Date(NOW.getTime() + 1000).toISOString()
    });
    assert.equal(
      (await fx.passes.findLiveDuplicate(
        COMMUNITY,
        holder.id,
        d.id,
        NOW
      ))?.id,
      third.id
    );
    assert.equal(
      await fx.passes.findLiveDuplicate(
        COMMUNITY,
        holder.id,
        d.id,
        new Date(NOW.getTime() + 5000)
      ),
      null
    );
  });

  it("rejects invalid validity intervals", async () => {
    const fx = fixture();
    const { holder, adminPrincipal } = await seedCommunity(fx);
    const d = await seedDefinition(fx, adminPrincipal);
    const past = new Date(NOW.getTime() - 1000);

    await assert.rejects(
      issuePass(fx, adminPrincipal, holder.id, d.id, {
        expiresAt: past.toISOString()
      }),
      (e: unknown) => e instanceof AppError && e.code === "VALIDATION_FAILED"
    );
    await assert.rejects(
      issuePass(fx, adminPrincipal, holder.id, d.id, {
        validFrom: futureIso(),
        expiresAt: NOW.toISOString()
      }),
      (e: unknown) => e instanceof AppError && e.code === "VALIDATION_FAILED"
    );
    await assert.rejects(
      issuePass(fx, adminPrincipal, holder.id, d.id, {
        expiresAt: "not-a-date"
      }),
      (e: unknown) => e instanceof AppError && e.code === "VALIDATION_FAILED"
    );
  });

  it("never accepts issuer identity from the request body", async () => {
    const fx = fixture();
    const { holder, adminPrincipal } = await seedCommunity(fx);
    const d = await seedDefinition(fx, adminPrincipal);
    await assert.rejects(
      fx.passService.issue(adminPrincipal, COMMUNITY, {
        passDefinitionId: d.id,
        memberId: holder.id,
        issuedByMemberId: "attacker"
      }),
      (e: unknown) => e instanceof AppError && e.code === "VALIDATION_FAILED"
    );
  });

  it("conceals issuance without passes:manage", async () => {
    const fx = fixture();
    const { holder } = await seedCommunity(fx);
    const d = await seedDefinition(fx, principalFor("w-admin"));
    await seedMember(fx, "w-reader", { permissions: READ_ONLY });
    await assert.rejects(
      issuePass(fx, principalFor("w-reader"), holder.id, d.id),
      (e: unknown) => e instanceof AppError && e.code === "RESOURCE_NOT_FOUND"
    );
  });
});

function futureIso() {
  return new Date(NOW.getTime() + 86_400_000).toISOString();
}

// --- PassService.setState / inspection ----------------------------------------

describe("PassService.setState", () => {
  it("suspends, resumes and revokes with terminal revocation", async () => {
    const fx = fixture();
    const { holder, adminPrincipal } = await seedCommunity(fx);
    const d = await seedDefinition(fx, adminPrincipal);
    const pass = await issuePass(fx, adminPrincipal, holder.id, d.id);

    const suspended = await fx.passService.setState(
      adminPrincipal,
      COMMUNITY,
      pass.id,
      { state: "suspended" }
    );
    assert.equal(suspended.state, "suspended");
    assert.equal(suspended.validity.reason, "SUSPENDED");

    const resumed = await fx.passService.setState(
      adminPrincipal,
      COMMUNITY,
      pass.id,
      { state: "active" }
    );
    assert.equal(resumed.state, "active");
    assert.equal(resumed.validity.valid, true);

    const revoked = await fx.passService.setState(
      adminPrincipal,
      COMMUNITY,
      pass.id,
      { state: "revoked" }
    );
    assert.equal(revoked.state, "revoked");
    assert.equal(revoked.revokedAt?.getTime(), NOW.getTime());
    assert.equal(revoked.validity.reason, "REVOKED");

    for (const state of ["active", "suspended"] as const) {
      await assert.rejects(
        fx.passService.setState(adminPrincipal, COMMUNITY, pass.id, { state }),
        (e: unknown) => e instanceof AppError && e.code === "CONFLICT"
      );
    }
    // Idempotent same-state write succeeds.
    const again = await fx.passService.setState(
      adminPrincipal,
      COMMUNITY,
      pass.id,
      { state: "revoked" }
    );
    assert.equal(again.state, "revoked");
  });

  it("cannot mutate holder, issuer or definition identity", async () => {
    const fx = fixture();
    const { holder, adminPrincipal } = await seedCommunity(fx);
    const d = await seedDefinition(fx, adminPrincipal);
    const pass = await issuePass(fx, adminPrincipal, holder.id, d.id);
    await assert.rejects(
      fx.passService.setState(adminPrincipal, COMMUNITY, pass.id, {
        state: "suspended",
        memberId: "other"
      }),
      (e: unknown) => e instanceof AppError && e.code === "VALIDATION_FAILED"
    );
  });

  it("enforces community scoping and permissions on reads", async () => {
    const fx = fixture();
    const { holder, adminPrincipal } = await seedCommunity(fx);
    const d = await seedDefinition(fx, adminPrincipal);
    const pass = await issuePass(fx, adminPrincipal, holder.id, d.id);

    await assert.rejects(
      fx.passService.getById(adminPrincipal, "comm-other", pass.id),
      (e: unknown) => e instanceof AppError && e.code === "RESOURCE_NOT_FOUND"
    );
    await seedMember(fx, "w-reader", { permissions: READ_ONLY });
    const reader = await fx.passService.getById(
      principalFor("w-reader"),
      COMMUNITY,
      pass.id
    );
    assert.equal(reader.id, pass.id);
    await assert.rejects(
      fx.passService.setState(principalFor("w-reader"), COMMUNITY, pass.id, {
        state: "revoked"
      }),
      (e: unknown) => e instanceof AppError && e.code === "RESOURCE_NOT_FOUND"
    );
  });
});

// --- Inspection and self-service ----------------------------------------------

describe("Pass inspection", () => {
  it("lists community passes with filters and holder self-service scoping", async () => {
    const fx = fixture();
    const { holder, adminPrincipal } = await seedCommunity(fx);
    const d = await seedDefinition(fx, adminPrincipal, {
      name: "D1",
      defaultValiditySeconds: null
    });
    const d2 = await seedDefinition(fx, adminPrincipal, { name: "D2" });
    const other = await seedMember(fx, "w-other", { permissions: [] });

    const p1 = await issuePass(fx, adminPrincipal, holder.id, d.id);
    const p2 = await issuePass(fx, adminPrincipal, other.id, d2.id);

    const all = await fx.passService.list(adminPrincipal, COMMUNITY, {});
    assert.equal(all.items.length, 2);

    const byMember = await fx.passService.list(adminPrincipal, COMMUNITY, {
      memberId: holder.id
    });
    assert.deepEqual(
      byMember.items.map((p) => p.id),
      [p1.id]
    );

    const byDef = await fx.passService.list(adminPrincipal, COMMUNITY, {
      passDefinitionId: d2.id
    });
    assert.deepEqual(
      byDef.items.map((p) => p.id),
      [p2.id]
    );

    await fx.passService.setState(adminPrincipal, COMMUNITY, p2.id, {
      state: "suspended"
    });
    const byState = await fx.passService.list(adminPrincipal, COMMUNITY, {
      state: "suspended"
    });
    assert.deepEqual(
      byState.items.map((p) => p.id),
      [p2.id]
    );

    // Holder self-service sees ONLY own passes, including history.
    const mine = await fx.passService.listMine(principalFor("w-holder"), {});
    assert.deepEqual(
      mine.items.map((p) => p.id),
      [p1.id]
    );
    const otherMine = await fx.passService.listMine(
      principalFor("w-other"),
      {}
    );
    assert.deepEqual(
      otherMine.items.map((p) => p.id),
      [p2.id]
    );
    // A wallet with no memberships sees an empty page, not an error.
    const nobody = await fx.passService.listMine(principalFor("w-nobody"), {});
    assert.equal(nobody.items.length, 0);
  });

  it("paginates deterministically", async () => {
    const fx = fixture();
    const { holder, adminPrincipal } = await seedCommunity(fx);
    const d = await seedDefinition(fx, adminPrincipal);
    for (let i = 0; i < 3; i += 1) {
      const m = await seedMember(fx, `w-pg-${i}`, { permissions: [] });
      await issuePass(fx, adminPrincipal, m.id, d.id);
    }
    const page1 = await fx.passService.list(adminPrincipal, COMMUNITY, {
      limit: 2
    });
    assert.equal(page1.items.length, 2);
    assert.ok(page1.nextCursor);
    const page2 = await fx.passService.list(adminPrincipal, COMMUNITY, {
      limit: 2,
      cursor: page1.nextCursor!
    });
    assert.equal(page2.items.length, 1);
    assert.equal(page2.nextCursor, null);
    const ids = new Set([
      ...page1.items.map((p) => p.id),
      ...page2.items.map((p) => p.id)
    ]);
    assert.equal(ids.size, 3);
  });
});
