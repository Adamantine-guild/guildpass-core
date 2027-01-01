import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { RoleService } from "./role.service.js";
import { MemberService } from "./member.service.js";
import { AuthorisationService } from "../authorisation/authorisation.service.js";
import { WalletService } from "../wallets/wallet.service.js";
import { AppError } from "../../errors/app-error.js";
import { COMMUNITY_PERMISSIONS } from "../authorisation/permissions.js";
import type { AuthenticatedPrincipal } from "../auth/types.js";
import { TEST_CLIENT_KEYPAIR } from "../../testing/stellar.js";
import {
  FakeAuthorisationRepository,
  InMemoryMemberRepository,
  InMemoryRoleRepository,
  InlineAdministrationUnitOfWork,
  MemoryWalletRepository,
  activeMemberContext
} from "../../testing/memory-repositories.js";

const COMMUNITY = "comm-1";
const OTHER_COMMUNITY = "comm-2";

function principal(): AuthenticatedPrincipal {
  return {
    walletId: "w-1",
    accountAddress: TEST_CLIENT_KEYPAIR.publicKey(),
    network: "testnet",
    sessionId: "test-session"
  };
}

function fixture() {
  const authzRepo = new FakeAuthorisationRepository();
  const members = new InMemoryMemberRepository();
  const roles = new InMemoryRoleRepository();
  members.linkRoles(roles);
  const uow = new InlineAdministrationUnitOfWork(authzRepo, members, roles);
  const authorisation = new AuthorisationService(authzRepo);
  const wallets = new WalletService(new MemoryWalletRepository());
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
  permissions: string[],
  communityId = COMMUNITY
) {
  fx.authzRepo.set(communityId, "w-1", activeMemberContext(permissions));
}

const ALL = [...COMMUNITY_PERMISSIONS];
const LIMITED_MANAGER = [
  "community:read",
  "members:read",
  "members:manage",
  "roles:read",
  "roles:manage"
];

async function seedAdmin(
  fx: ReturnType<typeof fixture>,
  communityId = COMMUNITY
) {
  const role = await fx.roles.create({
    communityId,
    name: "owner",
    description: null,
    permissions: [...ALL]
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

describe("RoleService.create", () => {
  it("creates a role with explicit permissions", async () => {
    const fx = fixture();
    grant(fx, ALL);
    const role = await fx.roleService.create(principal(), COMMUNITY, {
      name: "moderator",
      description: "Moderates members",
      permissions: ["members:read", "members:manage"]
    });
    assert.equal(role.name, "moderator");
    assert.deepEqual(role.permissions, ["members:read", "members:manage"]);
  });

  it("rejects invalid names, permissions and duplicates", async () => {
    const fx = fixture();
    grant(fx, ALL);
    const p = principal();

    await assert.rejects(
      fx.roleService.create(p, COMMUNITY, {
        name: "Bad Name!",
        permissions: ["members:read"]
      }),
      (e: unknown) => e instanceof AppError && e.code === "VALIDATION_FAILED"
    );
    await assert.rejects(
      fx.roleService.create(p, COMMUNITY, {
        name: "ok-name",
        permissions: ["not:a:permission"]
      }),
      (e: unknown) => e instanceof AppError && e.code === "VALIDATION_FAILED"
    );
    await assert.rejects(
      fx.roleService.create(p, COMMUNITY, {
        name: "ok-name",
        permissions: []
      }),
      (e: unknown) => e instanceof AppError && e.code === "VALIDATION_FAILED"
    );
    await assert.rejects(
      fx.roleService.create(p, COMMUNITY, {
        name: "ok-name",
        permissions: ["members:read", "members:read"]
      }),
      (e: unknown) => e instanceof AppError && e.code === "VALIDATION_FAILED"
    );

    await fx.roleService.create(p, COMMUNITY, {
      name: "taken",
      permissions: ["members:read"]
    });
    await assert.rejects(
      fx.roleService.create(p, COMMUNITY, {
        name: "taken",
        permissions: ["members:read"]
      }),
      (e: unknown) => e instanceof AppError && e.code === "CONFLICT"
    );
  });

  it("conceals without roles:manage and blocks escalation", async () => {
    const fx = fixture();
    grant(fx, ["community:read", "members:read"]);
    await assert.rejects(
      fx.roleService.create(principal(), COMMUNITY, {
        name: "x",
        permissions: ["members:read"]
      }),
      (e: unknown) => e instanceof AppError && e.code === "RESOURCE_NOT_FOUND"
    );

    // roles:manage holder WITHOUT passes:manage cannot mint pass roles.
    const fx2 = fixture();
    grant(fx2, LIMITED_MANAGER);
    await assert.rejects(
      fx2.roleService.create(principal(), COMMUNITY, {
        name: "escalator",
        permissions: ["passes:manage"]
      }),
      (e: unknown) => e instanceof AppError && e.code === "PERMISSION_DENIED"
    );
  });
});

describe("RoleService.update / remove", () => {
  it("updates name, description and permissions", async () => {
    const fx = fixture();
    grant(fx, ALL);
    const role = await fx.roleService.create(principal(), COMMUNITY, {
      name: "helper",
      permissions: ["members:read"]
    });
    const updated = await fx.roleService.update(
      principal(), COMMUNITY, role.id,
      { name: "helper-plus", description: "More help", permissions: ["members:read", "activity:read"] }
    );
    assert.equal(updated.name, "helper-plus");
    assert.deepEqual(updated.permissions, ["members:read", "activity:read"]);
  });

  it("rejects permission escalation on update", async () => {
    const fx = fixture();
    grant(fx, LIMITED_MANAGER);
    const role = await fx.roleService.create(principal(), COMMUNITY, {
      name: "limited",
      permissions: ["members:read"]
    });
    await assert.rejects(
      fx.roleService.update(principal(), COMMUNITY, role.id, {
        permissions: ["access:manage"]
      }),
      (e: unknown) => e instanceof AppError && e.code === "PERMISSION_DENIED"
    );
  });

  it("deletes a role and cascades assignments", async () => {
    const fx = fixture();
    grant(fx, ALL);
    const { member } = await seedAdmin(fx);
    const role = await fx.roleService.create(principal(), COMMUNITY, {
      name: "temp",
      permissions: ["members:read"]
    });
    await fx.roleService.assign(principal(), COMMUNITY, member.id, {
      roleId: role.id
    });
    await fx.roleService.remove(principal(), COMMUNITY, role.id);
    assert.equal(await fx.roles.findById(COMMUNITY, role.id), null);
    assert.equal(fx.roles.assignments.size, 1); // only owner assignment remains
  });

  it("returns 404 for missing roles and communities", async () => {
    const fx = fixture();
    grant(fx, ALL);
    await assert.rejects(
      fx.roleService.getById(principal(), COMMUNITY, "missing"),
      (e: unknown) => e instanceof AppError && e.code === "RESOURCE_NOT_FOUND"
    );
    await assert.rejects(
      fx.roleService.remove(principal(), OTHER_COMMUNITY, "x"),
      (e: unknown) => e instanceof AppError && e.code === "RESOURCE_NOT_FOUND"
    );
  });
});

describe("RoleService.assign / unassign", () => {
  it("assigns and removes a role within authority", async () => {
    const fx = fixture();
    grant(fx, ALL);
    const { member } = await seedAdmin(fx);
    const role = await fx.roleService.create(principal(), COMMUNITY, {
      name: "reader",
      permissions: ["activity:read"]
    });

    const assignment = await fx.roleService.assign(
      principal(), COMMUNITY, member.id, { roleId: role.id }
    );
    assert.equal(assignment.memberId, member.id);
    assert.equal(assignment.roleDefinitionId, role.id);

    // Duplicate assignment conflicts.
    await assert.rejects(
      fx.roleService.assign(principal(), COMMUNITY, member.id, {
        roleId: role.id
      }),
      (e: unknown) => e instanceof AppError && e.code === "CONFLICT"
    );

    await fx.roleService.unassign(principal(), COMMUNITY, member.id, role.id);
    await assert.rejects(
      fx.roleService.unassign(principal(), COMMUNITY, member.id, role.id),
      (e: unknown) => e instanceof AppError && e.code === "RESOURCE_NOT_FOUND"
    );
  });

  it("blocks cross-community assignment", async () => {
    const fx = fixture();
    grant(fx, ALL);
    const { member } = await seedAdmin(fx);
    // Role exists only in another community.
    const foreign = await fx.roles.create({
      communityId: OTHER_COMMUNITY,
      name: "foreign",
      description: null,
      permissions: ["members:read"]
    });
    await assert.rejects(
      fx.roleService.assign(principal(), COMMUNITY, member.id, {
        roleId: foreign.id
      }),
      (e: unknown) => e instanceof AppError && e.code === "RESOURCE_NOT_FOUND"
    );
  });

  it("blocks assigning roles that exceed actor authority", async () => {
    const fx = fixture();
    grant(fx, LIMITED_MANAGER);
    // A role with passes:manage exists (seeded directly, bypassing
    // create-time checks to simulate legacy data).
    const role = await fx.roles.create({
      communityId: COMMUNITY,
      name: "powerful",
      description: null,
      permissions: ["passes:manage"]
    });
    const member = await fx.members.createWithMembership({
      communityId: COMMUNITY,
      walletId: "w-target"
    });
    await assert.rejects(
      fx.roleService.assign(principal(), COMMUNITY, member.id, {
        roleId: role.id
      }),
      (e: unknown) => e instanceof AppError && e.code === "PERMISSION_DENIED"
    );
  });
});

describe("RoleService — last administrator protection", () => {
  it("rejects stripping admin permissions from the only admin role", async () => {
    const fx = fixture();
    grant(fx, ALL);
    const { role: ownerRole, member: admin } = await seedAdmin(fx);

    await assert.rejects(
      fx.roleService.update(principal(), COMMUNITY, ownerRole.id, {
        permissions: ["members:read"]
      }),
      (e: unknown) => e instanceof AppError && e.code === "CONFLICT"
    );
    // Role and assignment untouched.
    assert.equal((await fx.roles.findById(COMMUNITY, ownerRole.id))!.permissions.length, ALL.length);
    assert.equal(
      await fx.members.countEffectiveAdministrators(COMMUNITY, new Date()),
      1
    );
    void admin;
  });

  it("rejects deleting the only qualifying role", async () => {
    const fx = fixture();
    grant(fx, ALL);
    const { role: ownerRole } = await seedAdmin(fx);
    await assert.rejects(
      fx.roleService.remove(principal(), COMMUNITY, ownerRole.id),
      (e: unknown) => e instanceof AppError && e.code === "CONFLICT"
    );
    assert.ok(await fx.roles.findById(COMMUNITY, ownerRole.id));
  });

  it("rejects removing the last admin's qualifying assignment", async () => {
    const fx = fixture();
    grant(fx, ALL);
    const { role: ownerRole, member: admin } = await seedAdmin(fx);
    await assert.rejects(
      fx.roleService.unassign(principal(), COMMUNITY, admin.id, ownerRole.id),
      (e: unknown) => e instanceof AppError && e.code === "CONFLICT"
    );
  });

  it("allows admin removal when a second effective admin remains", async () => {
    const fx = fixture();
    grant(fx, ALL);
    const { role: ownerRole, member: admin1 } = await seedAdmin(fx);
    const admin2 = await fx.members.createWithMembership({
      communityId: COMMUNITY,
      walletId: "w-admin2"
    });
    await fx.roleService.assign(principal(), COMMUNITY, admin2.id, {
      roleId: ownerRole.id
    });
    // Removing admin1's assignment leaves admin2 → allowed.
    await fx.roleService.unassign(principal(), COMMUNITY, admin1.id, ownerRole.id);
    assert.equal(
      await fx.members.countEffectiveAdministrators(COMMUNITY, new Date()),
      1
    );
  });
});
