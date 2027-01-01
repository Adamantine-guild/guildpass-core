import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Networks } from "@stellar/stellar-sdk";
import { MemberService } from "./member.service.js";
import { RoleService } from "./role.service.js";
import { AuthorisationService } from "../authorisation/authorisation.service.js";
import { WalletService } from "../wallets/wallet.service.js";
import { AppError } from "../../errors/app-error.js";
import { COMMUNITY_PERMISSIONS } from "../authorisation/permissions.js";
import type { AuthenticatedPrincipal } from "../auth/types.js";
import { TEST_CLIENT_KEYPAIR, TEST_OTHER_KEYPAIR } from "../../testing/stellar.js";
import {
  FakeAuthorisationRepository,
  InMemoryMemberRepository,
  InMemoryRoleRepository,
  InlineAdministrationUnitOfWork,
  MemoryWalletRepository,
  activeMemberContext
} from "../../testing/memory-repositories.js";

const COMMUNITY = "comm-1";

function principalFor(keypair: typeof TEST_CLIENT_KEYPAIR, walletId = "w-1"): AuthenticatedPrincipal {
  return {
    walletId,
    accountAddress: keypair.publicKey(),
    network: Networks.TESTNET,
    sessionId: "test-session"
  };
}

function fixture() {
  const authzRepo = new FakeAuthorisationRepository();
  const members = new InMemoryMemberRepository();
  const roles = new InMemoryRoleRepository();
  const walletRepo = new MemoryWalletRepository();
  members.linkRoles(roles);
  members.linkWallets(walletRepo);
  const uow = new InlineAdministrationUnitOfWork(authzRepo, members, roles);
  const authorisation = new AuthorisationService(authzRepo);
  const wallets = new WalletService(walletRepo);
  return {
    authzRepo,
    members,
    roles,
    memberService: new MemberService(members, wallets, uow, authorisation),
    roleService: new RoleService(roles, members, uow, authorisation)
  };
}

function grant(
  fx: ReturnType<typeof fixture>,
  walletId: string,
  permissions: string[],
  communityId = COMMUNITY
) {
  fx.authzRepo.set(
    communityId,
    walletId,
    activeMemberContext(permissions)
  );
}

const ADMIN_PERMS = [...COMMUNITY_PERMISSIONS];

/** Seeds an effective administrator member + owner role in the repos. */
async function seedOwner(
  fx: ReturnType<typeof fixture>,
  communityId = COMMUNITY
) {
  const role = await fx.roles.create({
    communityId,
    name: "owner",
    description: null,
    permissions: [...ADMIN_PERMS]
  });
  const member = await fx.members.createWithMembership({
    communityId,
    walletId: "w-owner"
  });
  await fx.roles.assignRole({
    communityId,
    memberId: member.id,
    roleDefinitionId: role.id
  });
  return { role, member };
}

describe("MemberService.onboard", () => {
  it("onboards a wallet with an active membership", async () => {
    const fx = fixture();
    grant(fx, "w-1", ["members:manage"]);
    const principal = principalFor(TEST_CLIENT_KEYPAIR);

    const member = await fx.memberService.onboard(principal, COMMUNITY, {
      walletAddress: TEST_OTHER_KEYPAIR.publicKey()
    });

    assert.ok(member.id);
    assert.equal(member.communityId, COMMUNITY);
    assert.equal(member.membership?.state, "active");
    assert.equal(member.membership?.expiresAt, null);
    // Wallet created on the caller's network.
    assert.equal(member.wallet.network, Networks.TESTNET);
    assert.equal(member.wallet.address, TEST_OTHER_KEYPAIR.publicKey());
  });

  it("is idempotent-conflict on duplicate onboarding", async () => {
    const fx = fixture();
    grant(fx, "w-1", ["members:manage"]);
    const principal = principalFor(TEST_CLIENT_KEYPAIR);
    const input = { walletAddress: TEST_OTHER_KEYPAIR.publicKey() };

    await fx.memberService.onboard(principal, COMMUNITY, input);
    await assert.rejects(
      fx.memberService.onboard(principal, COMMUNITY, input),
      (e: unknown) => e instanceof AppError && e.code === "CONFLICT"
    );
  });

  it("rejects invalid and muxed wallet addresses", async () => {
    const fx = fixture();
    grant(fx, "w-1", ["members:manage"]);
    const principal = principalFor(TEST_CLIENT_KEYPAIR);

    await assert.rejects(
      fx.memberService.onboard(principal, COMMUNITY, {
        walletAddress: "not-an-address"
      }),
      (e: unknown) => e instanceof AppError && e.code === "VALIDATION_FAILED"
    );
    await assert.rejects(
      fx.memberService.onboard(principal, COMMUNITY, {
        walletAddress: "M" + "A".repeat(55)
      }),
      (e: unknown) => e instanceof AppError && e.code === "VALIDATION_FAILED"
    );
  });

  it("conceals communities the caller cannot manage", async () => {
    const fx = fixture();
    const principal = principalFor(TEST_CLIENT_KEYPAIR);
    await assert.rejects(
      fx.memberService.onboard(principal, COMMUNITY, {
        walletAddress: TEST_OTHER_KEYPAIR.publicKey()
      }),
      (e: unknown) => e instanceof AppError && e.code === "RESOURCE_NOT_FOUND"
    );
  });

  it("rejects unknown body fields including owner identity", async () => {
    const fx = fixture();
    grant(fx, "w-1", ["members:manage"]);
    const principal = principalFor(TEST_CLIENT_KEYPAIR);
    await assert.rejects(
      fx.memberService.onboard(principal, COMMUNITY, {
        walletAddress: TEST_OTHER_KEYPAIR.publicKey(),
        walletId: "attacker-wallet",
        role: "owner"
      }),
      (e: unknown) => e instanceof AppError && e.code === "VALIDATION_FAILED"
    );
  });

  it("assigns initial roles only with roles:manage and within authority", async () => {
    const fx = fixture();
    grant(fx, "w-1", ["members:manage", "roles:manage", "members:read", "roles:read", "community:read"]);
    const limited = await fx.roles.create({
      communityId: COMMUNITY,
      name: "greeter",
      description: null,
      permissions: ["members:read"]
    });
    const principal = principalFor(TEST_CLIENT_KEYPAIR);

    const member = await fx.memberService.onboard(principal, COMMUNITY, {
      walletAddress: TEST_OTHER_KEYPAIR.publicKey(),
      roleIds: [limited.id]
    });
    assert.deepEqual(
      member.roles.map((r) => r.id),
      [limited.id]
    );

    // Without roles:manage, roleIds are rejected (concealed).
    const fx2 = fixture();
    grant(fx2, "w-1", ["members:manage"]);
    await fx2.roles.create({
      communityId: COMMUNITY,
      name: "x",
      description: null,
      permissions: ["members:read"]
    });
    await assert.rejects(
      fx2.memberService.onboard(principalFor(TEST_CLIENT_KEYPAIR), COMMUNITY, {
        walletAddress: TEST_OTHER_KEYPAIR.publicKey(),
        roleIds: ["role-1"]
      }),
      (e: unknown) => e instanceof AppError && e.code === "RESOURCE_NOT_FOUND"
    );
  });

  it("rejects onboarding roles that exceed the actor's authority", async () => {
    const fx = fixture();
    // Actor can manage members/roles but lacks passes:manage.
    grant(fx, "w-1", [
      "community:read",
      "members:read",
      "members:manage",
      "roles:read",
      "roles:manage"
    ]);
    const powerful = await fx.roles.create({
      communityId: COMMUNITY,
      name: "powerful",
      description: null,
      permissions: ["passes:manage"]
    });
    // Bypass the create-time escalation check by writing the repo directly.
    powerful.permissions = ["members:read", "passes:manage"];
    fx.roles.roles.set(powerful.id, powerful);

    await assert.rejects(
      fx.memberService.onboard(principalFor(TEST_CLIENT_KEYPAIR), COMMUNITY, {
        walletAddress: TEST_OTHER_KEYPAIR.publicKey(),
        roleIds: [powerful.id]
      }),
      (e: unknown) => e instanceof AppError && e.code === "PERMISSION_DENIED"
    );
  });
});

describe("MemberService.list / getById", () => {
  it("lists members with members:read and paginates", async () => {
    const fx = fixture();
    grant(fx, "w-1", ["members:read"]);
    const principal = principalFor(TEST_CLIENT_KEYPAIR);
    await seedOwner(fx);
    for (let i = 0; i < 3; i++) {
      await fx.members.createWithMembership({
        communityId: COMMUNITY,
        walletId: `w-${i}`
      });
    }

    const page1 = await fx.memberService.list(principal, COMMUNITY, { limit: 2 });
    assert.equal(page1.items.length, 2);
    assert.ok(page1.nextCursor);
    const page2 = await fx.memberService.list(principal, COMMUNITY, {
      limit: 2,
      cursor: page1.nextCursor!
    });
    const all = [...page1.items, ...page2.items].map((m) => m.id);
    assert.equal(new Set(all).size, all.length);
  });

  it("denies listing without members:read", async () => {
    const fx = fixture();
    const principal = principalFor(TEST_CLIENT_KEYPAIR);
    await assert.rejects(
      fx.memberService.list(principal, COMMUNITY, {}),
      (e: unknown) => e instanceof AppError && e.code === "RESOURCE_NOT_FOUND"
    );
  });

  it("gets a member and conceals missing ones", async () => {
    const fx = fixture();
    grant(fx, "w-1", ["members:read"]);
    const { member } = await seedOwner(fx);
    const principal = principalFor(TEST_CLIENT_KEYPAIR);

    const fetched = await fx.memberService.getById(principal, COMMUNITY, member.id);
    assert.equal(fetched.id, member.id);
    assert.equal(fetched.roles.length, 1);
    assert.equal(fetched.roles[0].name, "owner");

    await assert.rejects(
      fx.memberService.getById(principal, COMMUNITY, "nope"),
      (e: unknown) => e instanceof AppError && e.code === "RESOURCE_NOT_FOUND"
    );
  });
});

describe("MemberService.updateMembership", () => {
  async function seedMember(
    fx: ReturnType<typeof fixture>,
    walletId = "w-target"
  ) {
    return fx.members.createWithMembership({
      communityId: COMMUNITY,
      walletId
    });
  }

  it("suspends and reactivates a membership", async () => {
    const fx = fixture();
    grant(fx, "w-1", ["members:manage"]);
    const target = await seedMember(fx);
    const principal = principalFor(TEST_CLIENT_KEYPAIR);

    const suspended = await fx.memberService.updateMembership(
      principal, COMMUNITY, target.id, { state: "suspended" }
    );
    assert.equal(suspended.state, "suspended");

    const reactivated = await fx.memberService.updateMembership(
      principal, COMMUNITY, target.id, { state: "active" }
    );
    assert.equal(reactivated.state, "active");
  });

  it("rejects unsupported transitions", async () => {
    const fx = fixture();
    grant(fx, "w-1", ["members:manage"]);
    const target = await seedMember(fx);
    const principal = principalFor(TEST_CLIENT_KEYPAIR);

    await fx.memberService.updateMembership(
      principal, COMMUNITY, target.id, { state: "revoked" }
    );
    await assert.rejects(
      fx.memberService.updateMembership(
        principal, COMMUNITY, target.id, { state: "suspended" }
      ),
      (e: unknown) => e instanceof AppError && e.code === "CONFLICT"
    );
    // revoked → active is allowed (reactivation).
    const back = await fx.memberService.updateMembership(
      principal, COMMUNITY, target.id, { state: "active" }
    );
    assert.equal(back.state, "active");
  });

  it("sets and clears expiresAt", async () => {
    const fx = fixture();
    grant(fx, "w-1", ["members:manage"]);
    const target = await seedMember(fx);
    const principal = principalFor(TEST_CLIENT_KEYPAIR);

    const future = new Date(Date.now() + 86_400_000).toISOString();
    const withExpiry = await fx.memberService.updateMembership(
      principal, COMMUNITY, target.id, { expiresAt: future }
    );
    assert.ok(withExpiry.expiresAt);

    const cleared = await fx.memberService.updateMembership(
      principal, COMMUNITY, target.id, { expiresAt: null }
    );
    assert.equal(cleared.expiresAt, null);
  });

  it("rejects empty and unknown-field patches", async () => {
    const fx = fixture();
    grant(fx, "w-1", ["members:manage"]);
    const target = await seedMember(fx);
    const principal = principalFor(TEST_CLIENT_KEYPAIR);

    await assert.rejects(
      fx.memberService.updateMembership(principal, COMMUNITY, target.id, {}),
      (e: unknown) => e instanceof AppError && e.code === "VALIDATION_FAILED"
    );
    await assert.rejects(
      fx.memberService.updateMembership(principal, COMMUNITY, target.id, {
        state: "active",
        memberId: "other"
      }),
      (e: unknown) => e instanceof AppError && e.code === "VALIDATION_FAILED"
    );
  });

  it("exposes membership: null for a member missing its Membership row", async () => {
    const fx = fixture();
    grant(fx, "w-1", ["members:read"]);
    const target = await seedMember(fx);
    // Simulate broken data: member exists, membership row does not.
    fx.members.records.get(target.id)!.membership = null;

    const fetched = await fx.memberService.getById(
      principalFor(TEST_CLIENT_KEYPAIR, "w-1"), COMMUNITY, target.id
    );
    // Never silently treated as active.
    assert.equal(fetched.membership, null);
  });

  it("returns 404 when updating a member without a Membership row", async () => {
    const fx = fixture();
    grant(fx, "w-1", ["members:manage"]);
    const target = await seedMember(fx);
    fx.members.records.get(target.id)!.membership = null;
    const principal = principalFor(TEST_CLIENT_KEYPAIR);

    await assert.rejects(
      fx.memberService.updateMembership(
        principal, COMMUNITY, target.id, { state: "suspended" }
      ),
      (e: unknown) => e instanceof AppError && e.code === "RESOURCE_NOT_FOUND"
    );
  });
});

describe("MemberService — last administrator protection", () => {
  it("rejects suspending the only effective administrator", async () => {
    const fx = fixture();
    grant(fx, "w-1", ["members:manage"]);
    const { member: admin } = await seedOwner(fx);
    // A second, non-admin member.
    const pleb = await fx.members.createWithMembership({
      communityId: COMMUNITY,
      walletId: "w-pleb"
    });
    const principal = principalFor(TEST_CLIENT_KEYPAIR);

    await assert.rejects(
      fx.memberService.updateMembership(
        principal, COMMUNITY, admin.id, { state: "suspended" }
      ),
      (e: unknown) => e instanceof AppError && e.code === "CONFLICT"
    );
    // Non-admin suspension is fine.
    const ok = await fx.memberService.updateMembership(
      principal, COMMUNITY, pleb.id, { state: "suspended" }
    );
    assert.equal(ok.state, "suspended");
  });

  it("rejects expiring the last administrator via expiresAt", async () => {
    const fx = fixture();
    grant(fx, "w-1", ["members:manage"]);
    const { member: admin } = await seedOwner(fx);
    const principal = principalFor(TEST_CLIENT_KEYPAIR);

    await assert.rejects(
      fx.memberService.updateMembership(
        principal,
        COMMUNITY,
        admin.id,
        { expiresAt: new Date(Date.now() - 1000).toISOString() }
      ),
      (e: unknown) => e instanceof AppError && e.code === "CONFLICT"
    );
  });

  it("allows admin removal when a second effective admin remains", async () => {
    const fx = fixture();
    grant(fx, "w-1", ["members:manage", "members:read"]);
    const { role: ownerRole } = await seedOwner(fx);
    // Second admin: another member holding an owner-equivalent role.
    const second = await fx.members.createWithMembership({
      communityId: COMMUNITY,
      walletId: "w-admin2"
    });
    await fx.roles.assignRole({
      communityId: COMMUNITY,
      memberId: second.id,
      roleDefinitionId: ownerRole.id
    });
    const admins = await fx.members.countEffectiveAdministrators(
      COMMUNITY,
      new Date()
    );
    assert.equal(admins, 2);

    const all = await fx.memberService.list(
      principalFor(TEST_CLIENT_KEYPAIR, "w-1"), COMMUNITY, {}
    );
    const firstAdmin = all.items.find((m) => m.walletId === "w-owner")!;
    const result = await fx.memberService.updateMembership(
      principalFor(TEST_CLIENT_KEYPAIR, "w-1"),
      COMMUNITY,
      firstAdmin.id,
      { state: "suspended" }
    );
    assert.equal(result.state, "suspended");
    assert.equal(
      await fx.members.countEffectiveAdministrators(COMMUNITY, new Date()),
      1
    );
  });
});
