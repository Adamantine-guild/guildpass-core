import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { PrismaClient } from "@prisma/client";
import { WalletService } from "../../modules/wallets/wallet.service.js";
import { PrismaWalletRepository } from "./wallet.repository.js";
import { PrismaAuthChallengeRepository } from "./auth-challenge.repository.js";
import { PrismaAuthorisationRepository } from "./authorisation.repository.js";
import { AuthorisationService } from "../../modules/authorisation/authorisation.service.js";
import { AppError } from "../../errors/app-error.js";
import { TEST_CLIENT_KEYPAIR } from "../../testing/stellar.js";
import { applyTestMigrations } from "../../testing/apply-migrations.js";
import { Networks } from "@stellar/stellar-sdk";

/**
 * PostgreSQL integration tests for Phase 04 persistence: wallet
 * identity, auth challenge lifecycle, and community authorisation reads.
 *
 * Same safety model as the community suite: requires DATABASE_URL_TEST
 * pointing at a database whose name contains "test"; skipped otherwise.
 */

const TEST_DATABASE_URL = process.env.DATABASE_URL_TEST;
const DB_NAME = TEST_DATABASE_URL
  ? new URL(TEST_DATABASE_URL).pathname.replace(/^\//, "")
  : "";
const SAFE_TO_RUN =
  !!TEST_DATABASE_URL && DB_NAME.toLowerCase().includes("test");

const describeDb = SAFE_TO_RUN ? describe : describe.skip;

// CI enforcement: when running under GitHub Actions, a missing or unsafe
// test database configuration must FAIL the suite, not silently skip.
if (!SAFE_TO_RUN && process.env.CI) {
  describe("PostgreSQL integration enforcement", () => {
    it("requires a safe DATABASE_URL_TEST in CI", () => {
      assert.fail(
        "DATABASE_URL_TEST is missing or unsafe; mandatory PostgreSQL integration tests cannot be skipped in CI."
      );
    });
  });
}

if (TEST_DATABASE_URL && !SAFE_TO_RUN) {
  console.warn(
    `[integration] DATABASE_URL_TEST database "${DB_NAME}" does not contain "test"; suite skipped for safety.`
  );
} else if (!TEST_DATABASE_URL) {
  console.warn(
    "[integration] DATABASE_URL_TEST not set; Phase 04 PostgreSQL integration tests skipped."
  );
}

const NETWORK = Networks.TESTNET;
const OTHER_NETWORK = Networks.PUBLIC;

describeDb("Auth & authorisation — PostgreSQL integration", () => {
  let prisma: PrismaClient;
  let walletService: WalletService;
  let challengeRepo: PrismaAuthChallengeRepository;
  let authorisationRepo: PrismaAuthorisationRepository;
  let authorisation: AuthorisationService;

  const walletAddress = TEST_CLIENT_KEYPAIR.publicKey();
  const suffix = Date.now().toString(36);
  const createdCommunityIds: string[] = [];
  const createdWalletIds: string[] = [];

  before(() => {
    applyTestMigrations();
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DATABASE_URL } } });
    walletService = new WalletService(new PrismaWalletRepository(prisma));
    challengeRepo = new PrismaAuthChallengeRepository(prisma);
    authorisationRepo = new PrismaAuthorisationRepository(prisma);
    authorisation = new AuthorisationService(authorisationRepo);
  });

  after(async () => {
    // Cleanup in FK-safe order.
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
    await prisma.community.deleteMany({ where: { id: { in: createdCommunityIds } } });
    await prisma.wallet.deleteMany({ where: { id: { in: createdWalletIds } } });
    // Scope to this suite's account: parallel suites share the test
    // database and may hold live challenges for other accounts.
    await prisma.authChallenge.deleteMany({
      where: { accountAddress: walletAddress }
    });
    await prisma.$disconnect();
  });

  it("creates and retrieves a wallet identity scoped to (address, network)", async () => {
    const wallet = await walletService.ensure(walletAddress, NETWORK);
    createdWalletIds.push(wallet.id);
    assert.equal(wallet.address, walletAddress);
    assert.equal(wallet.network, NETWORK);

    const again = await walletService.ensure(walletAddress, NETWORK);
    assert.equal(again.id, wallet.id);

    // Same address on a different network is a distinct identity.
    const otherNet = await walletService.ensure(walletAddress, OTHER_NETWORK);
    createdWalletIds.push(otherNet.id);
    assert.notEqual(otherNet.id, wallet.id);
    assert.equal(otherNet.network, OTHER_NETWORK);
  });

  it("handles concurrent first-time authentication of the same wallet", async () => {
    const fresh = `G${"B".repeat(55)}`; // uniqueness is what matters
    const results = await Promise.allSettled([
      walletService.ensure(fresh, NETWORK),
      walletService.ensure(fresh, NETWORK),
      walletService.ensure(fresh, NETWORK)
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    assert.equal(fulfilled.length, 3);
    const ids = new Set(
      fulfilled.map((r) => (r as PromiseFulfilledResult<{ id: string }>).value.id)
    );
    assert.equal(ids.size, 1, "all callers must resolve to the same wallet row");
    createdWalletIds.push([...ids][0]);
  });

  it("persists challenges and consumes them exactly once", async () => {
    const expiresAt = new Date(Date.now() + 60_000);
    const created = await challengeRepo.create({
      accountAddress: walletAddress,
      homeDomain: "auth.test",
      nonce: "A".repeat(64),
      network: NETWORK,
      expiresAt
    });

    const found = await challengeRepo.findByNonce("A".repeat(64), NETWORK);
    assert.equal(found?.id, created.id);

    // Concurrent consumption: exactly one wins.
    const results = await Promise.all([
      challengeRepo.consume(created.id),
      challengeRepo.consume(created.id),
      challengeRepo.consume(created.id)
    ]);
    assert.deepEqual(results.filter(Boolean).length, 1);

    // Already-consumed cannot be consumed again.
    assert.equal(await challengeRepo.consume(created.id), false);
  });

  it("refuses to consume expired challenges", async () => {
    const created = await challengeRepo.create({
      accountAddress: walletAddress,
      homeDomain: "auth.test",
      nonce: "B".repeat(64),
      network: NETWORK,
      expiresAt: new Date(Date.now() - 1000)
    });
    assert.equal(await challengeRepo.consume(created.id), false);
    const row = await prisma.authChallenge.findUnique({ where: { id: created.id } });
    assert.equal(row?.consumedAt, null);
  });

  it("resolves community access context with role permissions", async () => {
    const wallet = await walletService.ensure(walletAddress, NETWORK);
    if (!createdWalletIds.includes(wallet.id)) createdWalletIds.push(wallet.id);

    const community = await prisma.community.create({
      data: { name: "AuthZ Guild", slug: `authz-${suffix}` }
    });
    createdCommunityIds.push(community.id);

    const role = await prisma.roleDefinition.create({
      data: {
        communityId: community.id,
        name: "steward",
        permissions: ["community:read", "members:read"]
      }
    });
    const member = await prisma.member.create({
      data: { communityId: community.id, walletId: wallet.id }
    });
    await prisma.membership.create({
      data: { memberId: member.id, state: "active" }
    });
    await prisma.roleAssignment.create({
      data: {
        memberId: member.id,
        roleDefinitionId: role.id,
        communityId: community.id
      }
    });

    const principal = {
      walletId: wallet.id,
      accountAddress: wallet.address,
      network: wallet.network,
      sessionId: "it-session"
    };

    const allowed = await authorisation.authorize(
      principal,
      community.id,
      "community:read"
    );
    assert.equal(allowed.allowed, true);

    const denied = await authorisation.authorize(
      principal,
      community.id,
      "roles:manage"
    );
    assert.equal(denied.allowed, false);
    assert.equal(denied.reason, "missing_permission");
  });

  it("denies cross-community access and non-members", async () => {
    const walletA = await walletService.ensure(walletAddress, NETWORK);
    const walletB = await walletService.ensure(
      "G" + "C".repeat(55),
      NETWORK
    );
    createdWalletIds.push(walletB.id);

    const community = await prisma.community.create({
      data: { name: "Iso Guild", slug: `iso-${suffix}` }
    });
    createdCommunityIds.push(community.id);

    // walletA is a member; walletB is not.
    const memberA = await prisma.member.create({
      data: { communityId: community.id, walletId: walletA.id }
    });
    await prisma.membership.create({
      data: { memberId: memberA.id, state: "active" }
    });

    const principalB = {
      walletId: walletB.id,
      accountAddress: walletB.address,
      network: walletB.network,
      sessionId: "it-session"
    };
    const decision = await authorisation.authorize(
      principalB,
      community.id,
      "community:read"
    );
    assert.equal(decision.allowed, false);
    assert.equal(decision.reason, "not_a_member");
  });

  it("denies expired, suspended, and missing memberships", async () => {
    const wallet = await walletService.ensure(walletAddress, NETWORK);

    const cases: Array<{
      slug: string;
      state: string | null;
      expiresAt: Date | null;
      expected: string;
    }> = [
      { slug: `gate-none-${suffix}`, state: null, expiresAt: null, expected: "membership_inactive" },
      { slug: `gate-susp-${suffix}`, state: "suspended", expiresAt: null, expected: "membership_inactive" },
      { slug: `gate-exp-${suffix}`, state: "active", expiresAt: new Date(Date.now() - 1000), expected: "membership_expired" }
    ];

    const principal = {
      walletId: wallet.id,
      accountAddress: wallet.address,
      network: wallet.network,
      sessionId: "it-session"
    };

    for (const c of cases) {
      const community = await prisma.community.create({
        data: { name: c.slug, slug: c.slug }
      });
      createdCommunityIds.push(community.id);
      const communityRole = await prisma.roleDefinition.create({
        data: {
          communityId: community.id,
          name: "full",
          permissions: ["community:read"]
        }
      });
      const member = await prisma.member.create({
        data: { communityId: community.id, walletId: wallet.id }
      });
      if (c.state !== null) {
        await prisma.membership.create({
          data: { memberId: member.id, state: c.state, expiresAt: c.expiresAt }
        });
      }
      await prisma.roleAssignment.create({
        data: {
          memberId: member.id,
          roleDefinitionId: communityRole.id,
          communityId: community.id
        }
      });

      const decision = await authorisation.authorize(
        principal,
        community.id,
        "community:read"
      );
      assert.equal(decision.allowed, false, c.slug);
      assert.equal(decision.reason, c.expected, c.slug);
    }
  });

  it("grants nothing for unknown persisted permission strings", async () => {
    const wallet = await walletService.ensure(walletAddress, NETWORK);
    const community = await prisma.community.create({
      data: { name: "Perm Guild", slug: `perm-${suffix}` }
    });
    createdCommunityIds.push(community.id);
    const role = await prisma.roleDefinition.create({
      data: {
        communityId: community.id,
        name: "mislabeled",
        permissions: ["admin:everything", "*", "community:read"]
      }
    });
    const member = await prisma.member.create({
      data: { communityId: community.id, walletId: wallet.id }
    });
    await prisma.membership.create({
      data: { memberId: member.id, state: "active" }
    });
    await prisma.roleAssignment.create({
      data: {
        memberId: member.id,
        roleDefinitionId: role.id,
        communityId: community.id
      }
    });

    const principal = {
      walletId: wallet.id,
      accountAddress: wallet.address,
      network: wallet.network,
      sessionId: "it-session"
    };
    const allowed = await authorisation.authorize(
      principal,
      community.id,
      "community:read"
    );
    assert.equal(allowed.allowed, true);
    // Unknown persisted strings must be filtered out of the granted set.
    assert.deepEqual(allowed.permissions, ["community:read"]);

    const denied = await authorisation.authorize(
      principal,
      community.id,
      "members:manage"
    );
    assert.equal(denied.allowed, false);
    assert.equal(denied.reason, "missing_permission");
  });

  it("reflects role revocation and isolates multiple community memberships", async () => {
    const wallet = await walletService.ensure(walletAddress, NETWORK);
    const communityA = await prisma.community.create({
      data: { name: "MultiA", slug: `multi-a-${suffix}` }
    });
    const communityB = await prisma.community.create({
      data: { name: "MultiB", slug: `multi-b-${suffix}` }
    });
    createdCommunityIds.push(communityA.id, communityB.id);

    const roleA = await prisma.roleDefinition.create({
      data: {
        communityId: communityA.id,
        name: "member",
        permissions: ["community:read"]
      }
    });
    const roleB = await prisma.roleDefinition.create({
      data: { communityId: communityB.id, name: "member", permissions: [] }
    });

    // Same wallet is a member of both communities; only A grants the permission.
    for (const [community, role] of [
      [communityA, roleA],
      [communityB, roleB]
    ] as const) {
      const member = await prisma.member.create({
        data: { communityId: community.id, walletId: wallet.id }
      });
      await prisma.membership.create({
        data: { memberId: member.id, state: "active" }
      });
      await prisma.roleAssignment.create({
        data: {
          memberId: member.id,
          roleDefinitionId: role.id,
          communityId: community.id
        }
      });
    }

    const principal = {
      walletId: wallet.id,
      accountAddress: wallet.address,
      network: wallet.network,
      sessionId: "it-session"
    };

    const inA = await authorisation.authorize(
      principal,
      communityA.id,
      "community:read"
    );
    assert.equal(inA.allowed, true);

    const inB = await authorisation.authorize(
      principal,
      communityB.id,
      "community:read"
    );
    assert.equal(inB.allowed, false);
    assert.equal(inB.reason, "missing_permission");

    // Revoke the role assignment in A: the very next decision must deny.
    // Decisions are computed from persisted state, never token claims.
    await prisma.roleAssignment.deleteMany({
      where: { communityId: communityA.id, member: { walletId: wallet.id } }
    });
    const afterRevoke = await authorisation.authorize(
      principal,
      communityA.id,
      "community:read"
    );
    assert.equal(afterRevoke.allowed, false);
    assert.equal(afterRevoke.reason, "missing_permission");
  });

  it("enforces same-community role assignment at the database level", async () => {
    const wallet = await walletService.ensure(walletAddress, NETWORK);
    const communityA = await prisma.community.create({
      data: { name: "CommA", slug: `comm-a-${suffix}` }
    });
    const communityB = await prisma.community.create({
      data: { name: "CommB", slug: `comm-b-${suffix}` }
    });
    createdCommunityIds.push(communityA.id, communityB.id);

    const roleInB = await prisma.roleDefinition.create({
      data: { communityId: communityB.id, name: "mod", permissions: [] }
    });
    const memberInA = await prisma.member.create({
      data: { communityId: communityA.id, walletId: wallet.id }
    });

    // Member from community A + role from community B + communityId=A:
    // the compound FK to RoleDefinition(id, communityId) must reject it.
    await assert.rejects(
      prisma.roleAssignment.create({
        data: {
          memberId: memberInA.id,
          roleDefinitionId: roleInB.id,
          communityId: communityA.id
        }
      })
    );

    // And with communityId=B the member FK must reject it.
    await assert.rejects(
      prisma.roleAssignment.create({
        data: {
          memberId: memberInA.id,
          roleDefinitionId: roleInB.id,
          communityId: communityB.id
        }
      })
    );
  });
});
