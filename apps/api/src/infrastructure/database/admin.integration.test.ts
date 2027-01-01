import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { Keypair, Networks } from "@stellar/stellar-sdk";
import { PrismaClient } from "@prisma/client";
import { CommunityCreationService } from "../../modules/communities/community-creation.service.js";
import { MemberService } from "../../modules/administration/member.service.js";
import { RoleService } from "../../modules/administration/role.service.js";
import { AuthorisationService } from "../../modules/authorisation/authorisation.service.js";
import { PrismaCommunityBootstrapRepository } from "./community-bootstrap.repository.js";
import { PrismaMemberRepository } from "./member.repository.js";
import { PrismaRoleRepository } from "./role.repository.js";
import { PrismaAdministrationUnitOfWork } from "./administration-unit-of-work.js";
import { PrismaAuthorisationRepository } from "./authorisation.repository.js";
import { PrismaWalletRepository } from "./wallet.repository.js";
import { WalletService } from "../../modules/wallets/wallet.service.js";
import { AppError } from "../../errors/app-error.js";
import type { AuthenticatedPrincipal } from "../../modules/auth/types.js";
import {
  TEST_DATABASE_URL,
  describePostgresIntegration
} from "../../testing/postgres-integration.js";
import { applyTestMigrations } from "../../testing/apply-migrations.js";

/**
 * PostgreSQL integration tests for Phase 06: member onboarding,
 * membership lifecycle, role management, role assignments and the
 * last-effective-administrator invariant — including adversarial
 * concurrency — against a REAL disposable database.
 */

const NETWORK = Networks.TESTNET;

function principalFor(wallet: {
  id: string;
  address: string;
}): AuthenticatedPrincipal {
  return {
    walletId: wallet.id,
    accountAddress: wallet.address,
    network: NETWORK,
    sessionId: "admin-it-session"
  };
}

describePostgresIntegration(
  "Community administration — PostgreSQL integration",
  () => {
    let prisma: PrismaClient;
    let creation: CommunityCreationService;
    let members: MemberService;
    let roles: RoleService;
    let authorisation: AuthorisationService;
    let wallets: WalletService;
    let memberRepo: PrismaMemberRepository;

    const createdCommunityIds: string[] = [];
    const createdWalletIds: string[] = [];

    before(() => {
      applyTestMigrations();
      prisma = new PrismaClient({
        datasources: { db: { url: TEST_DATABASE_URL } }
      });
      wallets = new WalletService(new PrismaWalletRepository(prisma));
      authorisation = new AuthorisationService(
        new PrismaAuthorisationRepository(prisma)
      );
      memberRepo = new PrismaMemberRepository(prisma);
      const uow = new PrismaAdministrationUnitOfWork(prisma);
      members = new MemberService(memberRepo, wallets, uow, authorisation);
      roles = new RoleService(
        new PrismaRoleRepository(prisma),
        memberRepo,
        uow,
        authorisation
      );
      creation = new CommunityCreationService(
        new PrismaCommunityBootstrapRepository(prisma)
      );
    });

    after(async () => {
      await prisma.roleAssignment.deleteMany({
        where: { communityId: { in: createdCommunityIds } }
      });
      await prisma.roleDefinition.deleteMany({
        where: { communityId: { in: createdCommunityIds } }
      });
      await prisma.membership.deleteMany({
        where: { member: { communityId: { in: createdCommunityIds } } }
      });
      await prisma.member.deleteMany({
        where: { communityId: { in: createdCommunityIds } }
      });
      await prisma.community.deleteMany({
        where: { id: { in: createdCommunityIds } }
      });
      await prisma.wallet.deleteMany({
        where: { id: { in: createdWalletIds } }
      });
      await prisma.$disconnect();
    });

    /** Fresh wallet with a real canonical G... address per call. */
    async function newWallet() {
      const wallet = await wallets.ensure(
        Keypair.random().publicKey(),
        NETWORK
      );
      createdWalletIds.push(wallet.id);
      return wallet;
    }

    /** Community whose creator (wallet) is the effective owner. */
    async function newCommunity(wallet: {
      id: string;
      address: string;
    }) {
      const community = await creation.createCommunity(principalFor(wallet), {
        name: `Admin IT ${createdCommunityIds.length}`,
        slug: `admin-it-${Date.now().toString(36)}-${createdCommunityIds.length}-${Math.random()
          .toString(36)
          .slice(2, 8)}`
      });
      createdCommunityIds.push(community.id);
      return community;
    }

    /** Onboards `wallet` into `community` and assigns `roleId`. */
    async function onboardWithRole(
      admin: AuthenticatedPrincipal,
      communityId: string,
      wallet: { id: string; address: string },
      roleId: string
    ) {
      const member = await members.onboard(admin, communityId, {
        walletAddress: wallet.address,
        roleIds: [roleId]
      });
      return member;
    }

    /** Finds the community's owner RoleDefinition id. */
    async function ownerRoleId(communityId: string) {
      const role = await prisma.roleDefinition.findFirstOrThrow({
        where: { communityId, name: "owner" }
      });
      return role.id;
    }

    it("onboards a wallet with an active membership; duplicates conflict", async () => {
      const adminWallet = await newWallet();
      const targetWallet = await newWallet();
      const community = await newCommunity(adminWallet);
      const admin = principalFor(adminWallet);

      const member = await members.onboard(admin, community.id, {
        walletAddress: targetWallet.address
      });
      assert.equal(member.membership?.state, "active");
      assert.equal(member.wallet.address, targetWallet.address);
      assert.equal(member.roles.length, 0);

      // Persisted rows verified directly.
      const row = await prisma.member.findUniqueOrThrow({
        where: { id: member.id },
        include: { membership: true }
      });
      assert.equal(row.walletId, targetWallet.id);
      assert.equal(row.membership?.state, "active");
      assert.equal(row.membership?.expiresAt, null);

      await assert.rejects(
        members.onboard(admin, community.id, {
          walletAddress: targetWallet.address
        }),
        (e: unknown) => e instanceof AppError && e.code === "CONFLICT"
      );
    });

    it("onboarding with initial roles requires roles:manage authority", async () => {
      const adminWallet = await newWallet();
      const targetWallet = await newWallet();
      const community = await newCommunity(adminWallet);
      const admin = principalFor(adminWallet);

      const helper = await roles.create(admin, community.id, {
        name: "helper",
        permissions: ["activity:read"]
      });
      const member = await onboardWithRole(
        admin,
        community.id,
        targetWallet,
        helper.id
      );
      assert.deepEqual(
        member.roles.map((r) => r.id),
        [helper.id]
      );

      // Unknown role id → concealed 404 and NO member row left behind
      // (the whole onboarding transaction rolls back).
      const ghost = await newWallet();
      await assert.rejects(
        members.onboard(admin, community.id, {
          walletAddress: ghost.address,
          roleIds: ["role-does-not-exist"]
        }),
        (e: unknown) => e instanceof AppError && e.code === "RESOURCE_NOT_FOUND"
      );
      const leftover = await prisma.member.count({
        where: { communityId: community.id, walletId: ghost.id }
      });
      assert.equal(leftover, 0, "failed onboarding must roll back");
    });

    it("lists and retrieves members with deterministic pagination", async () => {
      const adminWallet = await newWallet();
      const community = await newCommunity(adminWallet);
      const admin = principalFor(adminWallet);

      const targets = [await newWallet(), await newWallet(), await newWallet()];
      for (const t of targets) {
        await members.onboard(admin, community.id, { walletAddress: t.address });
      }

      const p1 = await members.list(admin, community.id, { limit: 3 });
      assert.equal(p1.items.length, 3);
      assert.ok(p1.nextCursor);
      const p2 = await members.list(admin, community.id, {
        limit: 3,
        cursor: p1.nextCursor!
      });
      const ids = [...p1.items, ...p2.items].map((m) => m.id);
      assert.equal(new Set(ids).size, ids.length);
      // Owner member + 3 onboarded = 4 total.
      assert.equal(ids.length, 4);

      const one = await members.getById(admin, community.id, p1.items[0].id);
      assert.equal(one.id, p1.items[0].id);
      assert.ok(one.wallet.address.length > 0);
    });

    it("enforces the membership lifecycle and expiry against authorisation", async () => {
      const adminWallet = await newWallet();
      const targetWallet = await newWallet();
      const community = await newCommunity(adminWallet);
      const admin = principalFor(adminWallet);
      const target = principalFor(targetWallet);

      const member = await members.onboard(admin, community.id, {
        walletAddress: targetWallet.address
      });
      // No roles → no permissions even while active.
      const denied = await authorisation.authorize(
        target,
        community.id,
        "community:read"
      );
      assert.equal(denied.allowed, false);

      // Give the member a read role, then expire the membership.
      const reader = await roles.create(admin, community.id, {
        name: "reader",
        permissions: ["community:read"]
      });
      await roles.assign(admin, community.id, member.id, { roleId: reader.id });
      assert.equal(
        (await authorisation.authorize(target, community.id, "community:read")).allowed,
        true
      );

      const past = new Date(Date.now() - 60_000).toISOString();
      await members.updateMembership(admin, community.id, member.id, {
        expiresAt: past
      });
      const expired = await authorisation.authorize(
        target,
        community.id,
        "community:read"
      );
      assert.equal(expired.allowed, false);
      assert.equal(expired.reason, "membership_expired");

      // Suspend → revoke → reactivate cycle persists correctly.
      await members.updateMembership(admin, community.id, member.id, {
        state: "suspended"
      });
      let view = await members.getById(admin, community.id, member.id);
      assert.equal(view.membership?.state, "suspended");
      await members.updateMembership(admin, community.id, member.id, {
        state: "revoked"
      });
      view = await members.getById(admin, community.id, member.id);
      assert.equal(view.membership?.state, "revoked");
      await members.updateMembership(admin, community.id, member.id, {
        state: "active",
        expiresAt: null
      });
      view = await members.getById(admin, community.id, member.id);
      assert.equal(view.membership?.state, "active");
      assert.equal(view.membership?.expiresAt, null);

      // Illegal transition: revoked → suspended must conflict, while
      // revoked → active (reactivation) is allowed.
      await members.updateMembership(admin, community.id, member.id, {
        state: "revoked"
      });
      await assert.rejects(
        members.updateMembership(admin, community.id, member.id, {
          state: "suspended"
        }),
        (e: unknown) => e instanceof AppError && e.code === "CONFLICT"
      );
      await members.updateMembership(admin, community.id, member.id, {
        state: "active"
      });
      view = await members.getById(admin, community.id, member.id);
      assert.equal(view.membership?.state, "active");
    });

    it("manages roles with uniqueness, permission persistence and isolation", async () => {
      const adminWallet = await newWallet();
      const community = await newCommunity(adminWallet);
      const otherWallet = await newWallet();
      const otherCommunity = await newCommunity(otherWallet);
      const admin = principalFor(adminWallet);
      const otherAdmin = principalFor(otherWallet);

      const role = await roles.create(admin, community.id, {
        name: "steward",
        description: "Community steward",
        permissions: ["members:read", "activity:read"]
      });
      assert.deepEqual(role.permissions, ["members:read", "activity:read"]);

      // Duplicate name → CONFLICT.
      await assert.rejects(
        roles.create(admin, community.id, {
          name: "steward",
          permissions: ["members:read"]
        }),
        (e: unknown) => e instanceof AppError && e.code === "CONFLICT"
      );

      // Same name in a DIFFERENT community is fine (scoped uniqueness).
      const foreign = await roles.create(otherAdmin, otherCommunity.id, {
        name: "steward",
        permissions: ["members:read"]
      });
      assert.notEqual(foreign.communityId, community.id);

      // Cross-community reads/writes are concealed.
      await assert.rejects(
        roles.getById(admin, otherCommunity.id, role.id),
        (e: unknown) => e instanceof AppError && e.code === "RESOURCE_NOT_FOUND"
      );
      await assert.rejects(
        roles.update(admin, otherCommunity.id, role.id, { name: "x" }),
        (e: unknown) => e instanceof AppError && e.code === "RESOURCE_NOT_FOUND"
      );

      // Role listing is community-scoped and paginated.
      await roles.create(admin, community.id, {
        name: "clerk",
        permissions: ["roles:read"]
      });
      const page = await roles.list(admin, community.id, { limit: 1 });
      assert.equal(page.items.length, 1);
      assert.ok(page.nextCursor);
      const rest = await roles.list(admin, community.id, {
        limit: 50,
        cursor: page.nextCursor!
      });
      const names = [...page.items, ...rest.items].map((r) => r.name);
      assert.ok(names.includes("owner"));
      assert.ok(names.includes("steward"));
      assert.ok(names.includes("clerk"));
    });

    it("assigns and removes roles; duplicates and cross-community fail", async () => {
      const adminWallet = await newWallet();
      const community = await newCommunity(adminWallet);
      const otherWallet = await newWallet();
      const otherCommunity = await newCommunity(otherWallet);
      const admin = principalFor(adminWallet);
      const otherAdmin = principalFor(otherWallet);

      const targetWallet = await newWallet();
      const member = await members.onboard(admin, community.id, {
        walletAddress: targetWallet.address
      });
      const role = await roles.create(admin, community.id, {
        name: "clerk",
        permissions: ["activity:read"]
      });
      const foreignRole = await roles.create(otherAdmin, otherCommunity.id, {
        name: "foreign",
        permissions: ["activity:read"]
      });

      const assignment = await roles.assign(admin, community.id, member.id, {
        roleId: role.id
      });
      assert.equal(assignment.memberId, member.id);

      // Duplicate → CONFLICT.
      await assert.rejects(
        roles.assign(admin, community.id, member.id, { roleId: role.id }),
        (e: unknown) => e instanceof AppError && e.code === "CONFLICT"
      );

      // Foreign-community role cannot be assigned (compound FK + scope).
      await assert.rejects(
        roles.assign(admin, community.id, member.id, {
          roleId: foreignRole.id
        }),
        (e: unknown) => e instanceof AppError && e.code === "RESOURCE_NOT_FOUND"
      );

      // Member from another community cannot receive roles here.
      const foreignMember = await members.onboard(
        otherAdmin,
        otherCommunity.id,
        { walletAddress: (await newWallet()).address }
      );
      await assert.rejects(
        roles.assign(admin, community.id, foreignMember.id, {
          roleId: role.id
        }),
        (e: unknown) => e instanceof AppError && e.code === "RESOURCE_NOT_FOUND"
      );

      await roles.unassign(admin, community.id, member.id, role.id);
      await assert.rejects(
        roles.unassign(admin, community.id, member.id, role.id),
        (e: unknown) => e instanceof AppError && e.code === "RESOURCE_NOT_FOUND"
      );
    });

    it("role deletion cascades assignments but preserves the last admin", async () => {
      const adminWallet = await newWallet();
      const community = await newCommunity(adminWallet);
      const admin = principalFor(adminWallet);

      const targetWallet = await newWallet();
      const member = await members.onboard(admin, community.id, {
        walletAddress: targetWallet.address
      });
      const role = await roles.create(admin, community.id, {
        name: "temp",
        permissions: ["activity:read"]
      });
      await roles.assign(admin, community.id, member.id, { roleId: role.id });

      await roles.remove(admin, community.id, role.id);
      const assignments = await prisma.roleAssignment.count({
        where: { roleDefinitionId: role.id }
      });
      assert.equal(assignments, 0, "assignments must cascade");

      // Deleting the owner role would orphan the only admin → CONFLICT.
      const ownerId = await ownerRoleId(community.id);
      await assert.rejects(
        roles.remove(admin, community.id, ownerId),
        (e: unknown) => e instanceof AppError && e.code === "CONFLICT"
      );
      assert.ok(
        await prisma.roleDefinition.findUnique({ where: { id: ownerId } })
      );
    });

    it("protects the last effective administrator across all operations", async () => {
      const adminWallet = await newWallet();
      const community = await newCommunity(adminWallet);
      const admin = principalFor(adminWallet);
      const ownerId = await ownerRoleId(community.id);
      const adminMember = await prisma.member.findFirstOrThrow({
        where: { communityId: community.id, walletId: adminWallet.id }
      });

      // Suspend last admin → CONFLICT.
      await assert.rejects(
        members.updateMembership(admin, community.id, adminMember.id, {
          state: "suspended"
        }),
        (e: unknown) => e instanceof AppError && e.code === "CONFLICT"
      );
      // Revoke last admin → CONFLICT.
      await assert.rejects(
        members.updateMembership(admin, community.id, adminMember.id, {
          state: "revoked"
        }),
        (e: unknown) => e instanceof AppError && e.code === "CONFLICT"
      );
      // Past expiry on last admin → CONFLICT.
      await assert.rejects(
        members.updateMembership(admin, community.id, adminMember.id, {
          expiresAt: new Date(Date.now() - 1000).toISOString()
        }),
        (e: unknown) => e instanceof AppError && e.code === "CONFLICT"
      );
      // Strip owner role permissions → CONFLICT.
      await assert.rejects(
        roles.update(admin, community.id, ownerId, {
          permissions: ["members:read"]
        }),
        (e: unknown) => e instanceof AppError && e.code === "CONFLICT"
      );
      // Unassign the only admin's owner role → CONFLICT.
      await assert.rejects(
        roles.unassign(admin, community.id, adminMember.id, ownerId),
        (e: unknown) => e instanceof AppError && e.code === "CONFLICT"
      );

      // With a SECOND effective admin, removal of the first is allowed.
      const secondWallet = await newWallet();
      const second = await onboardWithRole(
        admin,
        community.id,
        secondWallet,
        ownerId
      );
      await members.updateMembership(admin, community.id, adminMember.id, {
        state: "suspended"
      });
      const remaining = await memberRepo.countEffectiveAdministrators(
        community.id,
        new Date()
      );
      assert.equal(remaining, 1);
      // The suspended first admin can no longer act.
      await assert.rejects(
        members.list(principalFor(adminWallet), community.id, {}),
        (e: unknown) => e instanceof AppError && e.code === "RESOURCE_NOT_FOUND"
      );
      void second;
    });

    it("serialises concurrent last-administrator removals", async () => {
      const walletA = await newWallet();
      const walletB = await newWallet();
      const community = await newCommunity(walletA);
      const adminA = principalFor(walletA);
      const adminB = principalFor(walletB);
      const ownerId = await ownerRoleId(community.id);

      // B becomes a second effective administrator via the owner role.
      const memberB = await onboardWithRole(
        adminA,
        community.id,
        walletB,
        ownerId
      );
      const memberA = await prisma.member.findFirstOrThrow({
        where: { communityId: community.id, walletId: walletA.id }
      });

      // A suspends B while B suspends A — collectively this would
      // eliminate every effective administrator. At most one may
      // commit; the invariant must hold afterwards.
      const [resA, resB] = await Promise.allSettled([
        members.updateMembership(adminA, community.id, memberB.id, {
          state: "suspended"
        }),
        members.updateMembership(adminB, community.id, memberA.id, {
          state: "suspended"
        })
      ]);

      const fulfilled = [resA, resB].filter((r) => r.status === "fulfilled");
      const rejected = [resA, resB].filter((r) => r.status === "rejected");
      assert.equal(
        fulfilled.length,
        1,
        "exactly one concurrent suspension may commit"
      );
      assert.equal(rejected.length, 1);
      assert.ok(
        (rejected[0] as PromiseRejectedResult).reason instanceof AppError
      );

      const admins = await memberRepo.countEffectiveAdministrators(
        community.id,
        new Date()
      );
      assert.ok(admins >= 1, "community must retain an effective admin");

      // The surviving admin can still manage the community: if A's
      // suspension committed, A remains active; otherwise B does.
      const survivor = resA.status === "fulfilled" ? adminA : adminB;
      const page = await members.list(survivor, community.id, {});
      assert.ok(page.items.length >= 1);
    });

    it("serialises concurrent role-permission strips", async () => {
      const walletA = await newWallet();
      const walletB = await newWallet();
      const community = await newCommunity(walletA);
      const adminA = principalFor(walletA);
      const adminB = principalFor(walletB);
      const ownerId = await ownerRoleId(community.id);
      await onboardWithRole(adminA, community.id, walletB, ownerId);

      // Both admins simultaneously try to strip the owner role's
      // permissions — every admin holds ONLY this role, so any commit
      // would eliminate all effective administrators. Both must fail.
      const [r1, r2] = await Promise.allSettled([
        roles.update(adminA, community.id, ownerId, {
          permissions: ["members:read"]
        }),
        roles.update(adminB, community.id, ownerId, {
          permissions: ["activity:read"]
        })
      ]);
      for (const r of [r1, r2]) {
        assert.equal(r.status, "rejected");
        assert.ok(
          (r as PromiseRejectedResult).reason instanceof AppError
        );
      }
      const admins = await memberRepo.countEffectiveAdministrators(
        community.id,
        new Date()
      );
      assert.equal(admins, 2, "both effective administrators must remain");
      const role = await prisma.roleDefinition.findUniqueOrThrow({
        where: { id: ownerId }
      });
      assert.ok(
        role.permissions.includes("members:manage") &&
          role.permissions.includes("roles:manage"),
        "owner role permissions must be unchanged"
      );
    });

    it("survives disconnect and reconnect", async () => {
      const wallet = await newWallet();
      const community = await newCommunity(wallet);
      const admin = principalFor(wallet);
      const member = await members.onboard(admin, community.id, {
        walletAddress: (await newWallet()).address
      });

      await prisma.$disconnect();
      const prisma2 = new PrismaClient({
        datasources: { db: { url: TEST_DATABASE_URL } }
      });
      try {
        const row = await prisma2.member.findUniqueOrThrow({
          where: { id: member.id },
          include: { membership: true }
        });
        assert.equal(row.membership?.state, "active");
        const rolesCount = await prisma2.roleDefinition.count({
          where: { communityId: community.id }
        });
        assert.ok(rolesCount >= 1);
      } finally {
        await prisma2.$disconnect();
        prisma = new PrismaClient({
          datasources: { db: { url: TEST_DATABASE_URL } }
        });
        // Rebind services to the fresh client.
        wallets = new WalletService(new PrismaWalletRepository(prisma));
        authorisation = new AuthorisationService(
          new PrismaAuthorisationRepository(prisma)
        );
        memberRepo = new PrismaMemberRepository(prisma);
        const uow = new PrismaAdministrationUnitOfWork(prisma);
        members = new MemberService(memberRepo, wallets, uow, authorisation);
        roles = new RoleService(
          new PrismaRoleRepository(prisma),
          memberRepo,
          uow,
          authorisation
        );
      }
    });
  }
);
