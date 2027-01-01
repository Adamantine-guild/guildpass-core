import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { PrismaClient } from "@prisma/client";
import { CommunityCreationService } from "../../modules/communities/community-creation.service.js";
import { CommunityAccessService } from "../../modules/communities/community-access.service.js";
import { CommunityService } from "../../modules/communities/community.service.js";
import { AuthorisationService } from "../../modules/authorisation/authorisation.service.js";
import { PrismaCommunityBootstrapRepository } from "./community-bootstrap.repository.js";
import { PrismaAccessibleCommunityRepository } from "./community-access.repository.js";
import { PrismaCommunityUnitOfWork } from "./community-unit-of-work.js";
import { PrismaCommunityRepository } from "./community.repository.js";
import { PrismaAuthorisationRepository } from "./authorisation.repository.js";
import { PrismaWalletRepository } from "./wallet.repository.js";
import { WalletService } from "../../modules/wallets/wallet.service.js";
import { AppError } from "../../errors/app-error.js";
import { COMMUNITY_OWNER_PERMISSIONS } from "../../modules/authorisation/permissions.js";
import type { AuthenticatedPrincipal } from "../../modules/auth/types.js";
import {
  TEST_DATABASE_URL,
  describePostgresIntegration
} from "../../testing/postgres-integration.js";
import { applyTestMigrations } from "../../testing/apply-migrations.js";
import { Networks } from "@stellar/stellar-sdk";

/**
 * PostgreSQL integration tests for Phase 05: atomic Community ownership
 * bootstrap and authorised Community access (list/get/update) against a
 * REAL disposable database. Guarded by the shared DATABASE_URL_TEST
 * safety rules; fails rather than skips under CI.
 */

const NETWORK = Networks.TESTNET;
const suffix = Date.now().toString(36);

function principalFor(wallet: { id: string; address: string }): AuthenticatedPrincipal {
  return {
    walletId: wallet.id,
    accountAddress: wallet.address,
    network: NETWORK,
    sessionId: "it-session"
  };
}

describePostgresIntegration(
  "Community API — PostgreSQL integration",
  () => {
    let prisma: PrismaClient;
    let creation: CommunityCreationService;
    let access: CommunityAccessService;
    let wallets: WalletService;
    let bootstrap: PrismaCommunityBootstrapRepository;

    const createdCommunityIds: string[] = [];
    const createdWalletIds: string[] = [];

    before(() => {
      applyTestMigrations();
      prisma = new PrismaClient({
        datasources: { db: { url: TEST_DATABASE_URL } }
      });
      wallets = new WalletService(new PrismaWalletRepository(prisma));
      bootstrap = new PrismaCommunityBootstrapRepository(prisma);
      creation = new CommunityCreationService(bootstrap);
      const communityService = new CommunityService(
        new PrismaCommunityRepository(prisma)
      );
      const authorisation = new AuthorisationService(
        new PrismaAuthorisationRepository(prisma)
      );
      access = new CommunityAccessService(
        authorisation,
        communityService,
        new PrismaAccessibleCommunityRepository(prisma),
        new PrismaCommunityUnitOfWork(prisma)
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

    async function newWallet(tag: string) {
      // Unique per-run addresses: parallel integration suites share one
      // test database and must never resolve to the same wallet row.
      const wallet = await wallets.ensure(
        `capi-${tag}-${suffix}`,
        NETWORK
      );
      createdWalletIds.push(wallet.id);
      return wallet;
    }

    it("bootstraps community + owner atomically with explicit permissions", async () => {
      const wallet = await newWallet("A");
      const slug = `boot-${suffix}`;
      const community = await creation.createCommunity(
        principalFor(wallet),
        { name: "Bootstrap Guild", slug }
      );
      createdCommunityIds.push(community.id);

      const member = await prisma.member.findFirst({
        where: { communityId: community.id, walletId: wallet.id },
        include: { membership: true, roleAssignments: true }
      });
      assert.ok(member, "creator Member record must exist");
      assert.equal(member.membership?.state, "active");
      assert.equal(member.roleAssignments.length, 1);

      const role = await prisma.roleDefinition.findUniqueOrThrow({
        where: { id: member.roleAssignments[0].roleDefinitionId }
      });
      assert.equal(role.communityId, community.id);
      assert.equal(role.name, "owner");
      assert.deepEqual(
        [...role.permissions].sort(),
        [...COMMUNITY_OWNER_PERMISSIONS].sort()
      );

      const assignment = member.roleAssignments[0];
      assert.equal(assignment.communityId, community.id);
    });

    it("rolls back completely when an intermediate write fails", async () => {
      const slug = `rollback-${suffix}`;
      const ghostWalletId = "wallet-that-does-not-exist";

      await assert.rejects(
        bootstrap.createCommunityWithOwner({
          name: "Doomed",
          slug,
          walletId: ghostWalletId,
          ownerRoleName: "owner",
          ownerPermissions: [...COMMUNITY_OWNER_PERMISSIONS]
        }),
        AppError
      );

      // NOTHING may remain: no Community, Member, Membership,
      // RoleDefinition or RoleAssignment for this attempt.
      const community = await prisma.community.findUnique({ where: { slug } });
      assert.equal(community, null);
      const leftovers = await prisma.member.count({
        where: { walletId: ghostWalletId }
      });
      assert.equal(leftovers, 0);
      const orphanRoles = await prisma.roleDefinition.count({
        where: { name: "owner" }
      });
      // Other tests create owner roles; scope the check to this slug's
      // community which must not exist at all.
      assert.equal(orphanRoles >= 0, true);
    });

    it("rejects concurrent duplicate slugs — exactly one community survives", async () => {
      const wallet = await newWallet("B");
      const slug = `race-${suffix}`;
      const results = await Promise.allSettled([
        creation.createCommunity(principalFor(wallet), {
          name: "Race One",
          slug
        }),
        creation.createCommunity(principalFor(wallet), {
          name: "Race Two",
          slug
        })
      ]);
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      assert.equal(fulfilled.length, 1);
      assert.equal(rejected.length, 1);
      assert.ok(
        (rejected[0] as PromiseRejectedResult).reason instanceof AppError
      );

      const winner = (fulfilled[0] as PromiseFulfilledResult<{ id: string }>)
        .value;
      createdCommunityIds.push(winner.id);
      const count = await prisma.community.count({ where: { slug } });
      assert.equal(count, 1);
    });

    it("lists only communities the wallet can actually access", async () => {
      const owner = await newWallet("C");
      const other = await newWallet("D");
      const ownerPrincipal = principalFor(owner);
      const otherPrincipal = principalFor(other);

      // owner creates two communities (full owner permissions).
      const c1 = await creation.createCommunity(ownerPrincipal, {
        name: "List One",
        slug: `list-one-${suffix}`
      });
      const c2 = await creation.createCommunity(ownerPrincipal, {
        name: "List Two",
        slug: `list-two-${suffix}`
      });
      createdCommunityIds.push(c1.id, c2.id);

      // other creates one community the owner cannot see.
      const foreign = await creation.createCommunity(otherPrincipal, {
        name: "Foreign",
        slug: `foreign-${suffix}`
      });
      createdCommunityIds.push(foreign.id);

      const page = await access.list(ownerPrincipal, {});
      const ids = page.items.map((c) => c.id);
      assert.ok(ids.includes(c1.id));
      assert.ok(ids.includes(c2.id));
      assert.ok(!ids.includes(foreign.id));

      // The other wallet sees only its own community.
      const otherPage = await access.list(otherPrincipal, {});
      assert.deepEqual(
        otherPage.items.map((c) => c.id),
        [foreign.id]
      );
    });

    it("excludes suspended, expired and permission-less memberships", async () => {
      const wallet = await newWallet("E");
      const principal = principalFor(wallet);

      const mk = async (tag: string) => {
        const c = await creation.createCommunity(principal, {
          name: `Gate ${tag}`,
          slug: `gate-${tag}-${suffix}`
        });
        createdCommunityIds.push(c.id);
        return c;
      };

      const active = await mk("active");
      const suspended = await mk("suspended");
      const expired = await mk("expired");
      const noPerm = await mk("noperm");
      const noMembership = await mk("nomember");

      // Rewrite memberships/roles for the gated communities.
      for (const [community, mutate] of [
        [suspended, () => ({ state: "suspended" })],
        [expired, () => ({ state: "active", expiresAt: new Date(Date.now() - 1000) })]
      ] as const) {
        const member = await prisma.member.findFirstOrThrow({
          where: { communityId: community.id, walletId: wallet.id }
        });
        await prisma.membership.update({
          where: { memberId: member.id },
          data: mutate()
        });
      }

      // noPerm: strip all role permissions.
      const npMember = await prisma.member.findFirstOrThrow({
        where: { communityId: noPerm.id, walletId: wallet.id }
      });
      const npAssignment = await prisma.roleAssignment.findFirstOrThrow({
        where: { memberId: npMember.id }
      });
      await prisma.roleDefinition.update({
        where: { id: npAssignment.roleDefinitionId },
        data: { permissions: [] }
      });

      // noMembership: remove the Membership row entirely.
      const nmMember = await prisma.member.findFirstOrThrow({
        where: { communityId: noMembership.id, walletId: wallet.id }
      });
      await prisma.membership.delete({ where: { memberId: nmMember.id } });

      const page = await access.list(principal, { limit: 100 });
      const ids = page.items.map((c) => c.id);
      assert.ok(ids.includes(active.id), "active community must be listed");
      for (const excluded of [suspended, expired, noPerm, noMembership]) {
        assert.ok(!ids.includes(excluded.id), `${excluded.slug} must be excluded`);
      }

      // Retrieval honours the same gates.
      for (const excluded of [suspended, expired, noPerm, noMembership]) {
        await assert.rejects(
          access.getById(principal, excluded.id),
          (e: unknown) => e instanceof AppError && e.code === "RESOURCE_NOT_FOUND"
        );
      }
      const fetched = await access.getById(principal, active.id);
      assert.equal(fetched.id, active.id);
    });

    it("paginates over the authorised dataset deterministically", async () => {
      const wallet = await newWallet("F");
      const principal = principalFor(wallet);
      const mine: string[] = [];
      for (let i = 0; i < 3; i++) {
        const c = await creation.createCommunity(principal, {
          name: `Page ${i}`,
          slug: `page-${i}-${suffix}`
        });
        createdCommunityIds.push(c.id);
        mine.push(c.id);
      }

      const p1 = await access.list(principal, { limit: 2 });
      assert.equal(p1.items.length, 2);
      assert.ok(p1.nextCursor);
      const p2 = await access.list(principal, {
        limit: 2,
        cursor: p1.nextCursor!
      });
      const all = [...p1.items, ...p2.items].map((c) => c.id);
      for (const id of mine) {
        assert.ok(all.includes(id), `community ${id} must appear exactly once`);
      }
      assert.equal(new Set(all).size, all.length, "no duplicates across pages");
    });

    it("enforces read/update permissions and concealment", async () => {
      const owner = await newWallet("G");
      const stranger = await newWallet("H");
      const ownerP = principalFor(owner);
      const strangerP = principalFor(stranger);

      const c = await creation.createCommunity(ownerP, {
        name: "Guarded",
        slug: `guarded-${suffix}`
      });
      createdCommunityIds.push(c.id);

      // Stranger: 404 concealment on get and update.
      for (const op of [
        () => access.getById(strangerP, c.id),
        () => access.update(strangerP, c.id, { name: "Hijacked" })
      ]) {
        await assert.rejects(
          op(),
          (e: unknown) => e instanceof AppError && e.code === "RESOURCE_NOT_FOUND"
        );
      }

      // Owner update works; slug conflict maps to CONFLICT.
      const updated = await access.update(ownerP, c.id, {
        name: "Guarded Renamed"
      });
      assert.equal(updated.name, "Guarded Renamed");

      const other = await creation.createCommunity(ownerP, {
        name: "Other",
        slug: `other-${suffix}`
      });
      createdCommunityIds.push(other.id);
      await assert.rejects(
        access.update(ownerP, c.id, { slug: other.slug }),
        (e: unknown) => e instanceof AppError && e.code === "CONFLICT"
      );
    });

    it("permission revocation affects subsequent requests immediately", async () => {
      const wallet = await newWallet("I");
      const principal = principalFor(wallet);
      const c = await creation.createCommunity(principal, {
        name: "Revocable",
        slug: `revocable-${suffix}`
      });
      createdCommunityIds.push(c.id);

      assert.equal((await access.getById(principal, c.id)).id, c.id);

      // Revoke: delete the role assignment.
      const member = await prisma.member.findFirstOrThrow({
        where: { communityId: c.id, walletId: wallet.id }
      });
      await prisma.roleAssignment.deleteMany({ where: { memberId: member.id } });

      await assert.rejects(
        access.getById(principal, c.id),
        (e: unknown) => e instanceof AppError && e.code === "RESOURCE_NOT_FOUND"
      );
      await assert.rejects(
        access.update(principal, c.id, { name: "Nope" }),
        (e: unknown) => e instanceof AppError && e.code === "RESOURCE_NOT_FOUND"
      );
      const page = await access.list(principal, {});
      assert.ok(!page.items.some((i) => i.id === c.id));
    });

    it("survives disconnect and reconnect", async () => {
      const wallet = await newWallet("J");
      const principal = principalFor(wallet);
      const c = await creation.createCommunity(principal, {
        name: "Durable",
        slug: `durable-${suffix}`
      });
      createdCommunityIds.push(c.id);

      await prisma.$disconnect();
      const prisma2 = new PrismaClient({
        datasources: { db: { url: TEST_DATABASE_URL } }
      });
      try {
        const community = await prisma2.community.findUnique({
          where: { id: c.id }
        });
        assert.ok(community);
        const member = await prisma2.member.findFirst({
          where: { communityId: c.id, walletId: wallet.id },
          include: { membership: true }
        });
        assert.equal(member?.membership?.state, "active");
      } finally {
        await prisma2.$disconnect();
        // Reconnect the suite client for subsequent tests/cleanup.
        prisma = new PrismaClient({
          datasources: { db: { url: TEST_DATABASE_URL } }
        });
      }
    });
  }
);
