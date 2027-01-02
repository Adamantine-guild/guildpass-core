import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { Keypair, Networks } from "@stellar/stellar-sdk";
import { PrismaClient } from "@prisma/client";
import { CommunityCreationService } from "../../modules/communities/community-creation.service.js";
import { MemberService } from "../../modules/administration/member.service.js";
import { RoleService } from "../../modules/administration/role.service.js";
import { PassDefinitionService } from "../../modules/passes/pass-definition.service.js";
import { PassService } from "../../modules/passes/pass.service.js";
import { evaluatePassValidity } from "../../modules/passes/validity.js";
import { AuthorisationService } from "../../modules/authorisation/authorisation.service.js";
import { PrismaCommunityBootstrapRepository } from "./community-bootstrap.repository.js";
import { PrismaMemberRepository } from "./member.repository.js";
import { PrismaRoleRepository } from "./role.repository.js";
import { PrismaAdministrationUnitOfWork } from "./administration-unit-of-work.js";
import { PrismaPassDefinitionRepository } from "./pass-definition.repository.js";
import { PrismaPassRepository } from "./pass.repository.js";
import { PrismaPassUnitOfWork } from "./pass-unit-of-work.js";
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
 * PostgreSQL integration tests for Phase 07: PassDefinition and issued
 * Pass persistence, community-scoped foreign-key integrity, issuance
 * eligibility, duplicate policy, lifecycle management, holder
 * self-service and adversarial concurrency — against a REAL disposable
 * database.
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
    sessionId: "pass-it-session"
  };
}

function isAppError(error: unknown, code: string): boolean {
  return error instanceof AppError && error.code === code;
}

describePostgresIntegration("Pass lifecycle — PostgreSQL integration", () => {
  let prisma: PrismaClient;
  let creation: CommunityCreationService;
  let members: MemberService;
  let roles: RoleService;
  let definitions: PassDefinitionService;
  let passes: PassService;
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
    const authorisation = new AuthorisationService(
      new PrismaAuthorisationRepository(prisma)
    );
    memberRepo = new PrismaMemberRepository(prisma);
    const adminUow = new PrismaAdministrationUnitOfWork(prisma);
    members = new MemberService(memberRepo, adminUow, authorisation);
    roles = new RoleService(
      new PrismaRoleRepository(prisma),
      memberRepo,
      adminUow,
      authorisation
    );
    const passUow = new PrismaPassUnitOfWork(prisma);
    definitions = new PassDefinitionService(
      new PrismaPassDefinitionRepository(prisma),
      passUow,
      authorisation
    );
    passes = new PassService(
      new PrismaPassRepository(prisma),
      passUow,
      authorisation
    );
    creation = new CommunityCreationService(
      new PrismaCommunityBootstrapRepository(prisma)
    );
  });

  after(async () => {
    await prisma.pass.deleteMany({
      where: { communityId: { in: createdCommunityIds } }
    });
    await prisma.passDefinition.deleteMany({
      where: { communityId: { in: createdCommunityIds } }
    });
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

  async function newWallet() {
    const wallet = await wallets.ensure(
      Keypair.random().publicKey(),
      NETWORK
    );
    createdWalletIds.push(wallet.id);
    return wallet;
  }

  async function newCommunity(wallet: { id: string; address: string }) {
    const community = await creation.createCommunity(principalFor(wallet), {
      name: `Pass IT ${createdCommunityIds.length}`,
      slug: `pass-it-${Date.now().toString(36)}-${createdCommunityIds.length}-${Math.random()
        .toString(36)
        .slice(2, 8)}`
    });
    createdCommunityIds.push(community.id);
    return community;
  }

  /** Community + admin principal + onboarded plain member. */
  async function seed() {
    const adminWallet = await newWallet();
    const community = await newCommunity(adminWallet);
    const admin = principalFor(adminWallet);
    const holderWallet = await newWallet();
    const holder = await members.onboard(admin, community.id, {
      walletAddress: holderWallet.address
    });
    const holderPrincipal = principalFor(holderWallet);
    return { admin, adminWallet, community, holder, holderWallet, holderPrincipal };
  }

  async function seedDefinition(
    admin: AuthenticatedPrincipal,
    communityId: string,
    input: Record<string, unknown> = { name: "Premium" }
  ) {
    return definitions.create(admin, communityId, input);
  }

  // 1-2. Definition and Pass persistence.
  it("persists PassDefinitions and issued Passes", async () => {
    const { admin, community, holder } = await seed();
    const def = await seedDefinition(admin, community.id, {
      name: "Premium",
      description: "desc",
      defaultValiditySeconds: 3600
    });

    const stored = await prisma.passDefinition.findUniqueOrThrow({
      where: { id: def.id }
    });
    assert.equal(stored.communityId, community.id);
    assert.equal(stored.state, "active");

    const pass = await passes.issue(admin, community.id, {
      passDefinitionId: def.id,
      memberId: holder.id,
      expiresAt: new Date(Date.now() + 7200_000).toISOString()
    });
    const row = await prisma.pass.findUniqueOrThrow({
      where: { id: pass.id }
    });
    assert.equal(row.communityId, community.id);
    assert.equal(row.memberId, holder.id);
    assert.equal(row.passDefinitionId, def.id);
    assert.equal(row.state, "active");
    assert.ok(row.issuedAt instanceof Date);
    assert.ok(row.validFrom instanceof Date);
    assert.ok(row.expiresAt instanceof Date);
  });

  // 3. Database-level community isolation via compound foreign keys.
  it("rejects cross-community references at the database level", async () => {
    const a = await seed();
    const b = await seed();
    const defA = await seedDefinition(a.admin, a.community.id);

    // Direct insert pairing community A's definition with community B's
    // member must violate the compound FK — the database, not the
    // service, is the last line of defence.
    await assert.rejects(
      prisma.pass.create({
        data: {
          communityId: b.community.id,
          passDefinitionId: defA.id,
          memberId: b.holder.id,
          issuedByMemberId: b.holder.id,
          state: "active",
          issuedAt: new Date(),
          validFrom: new Date()
        }
      }),
      (e: unknown) =>
        typeof e === "object" &&
        e !== null &&
        (e as { code?: string }).code === "P2003"
    );
  });

  // 4. Cross-community issuance rejection through the service.
  it("rejects cross-community issuance through the service", async () => {
    const a = await seed();
    const b = await seed();
    const defA = await seedDefinition(a.admin, a.community.id);

    await assert.rejects(
      passes.issue(a.admin, a.community.id, {
        passDefinitionId: defA.id,
        memberId: b.holder.id
      }),
      (e: unknown) => isAppError(e, "RESOURCE_NOT_FOUND")
    );
    await assert.rejects(
      passes.issue(b.admin, b.community.id, {
        passDefinitionId: defA.id,
        memberId: b.holder.id
      }),
      (e: unknown) => isAppError(e, "RESOURCE_NOT_FOUND")
    );
  });

  // 5. Member eligibility enforcement.
  it("enforces member eligibility at issuance", async () => {
    const { admin, community, holder } = await seed();
    const def = await seedDefinition(admin, community.id);

    await members.updateMembership(admin, community.id, holder.id, {
      state: "suspended"
    });
    await assert.rejects(
      passes.issue(admin, community.id, {
        passDefinitionId: def.id,
        memberId: holder.id
      }),
      (e: unknown) => isAppError(e, "CONFLICT")
    );

    await members.updateMembership(admin, community.id, holder.id, {
      state: "active"
    });
    const pass = await passes.issue(admin, community.id, {
      passDefinitionId: def.id,
      memberId: holder.id
    });
    assert.equal(pass.state, "active");
  });

  // 6. Definition availability enforcement.
  it("blocks issuance while a definition is inactive, without revoking passes", async () => {
    const { admin, community, holder } = await seed();
    const def = await seedDefinition(admin, community.id);
    const pass = await passes.issue(admin, community.id, {
      passDefinitionId: def.id,
      memberId: holder.id
    });

    await definitions.update(admin, community.id, def.id, {
      state: "inactive"
    });
    const other = await members.onboard(admin, community.id, {
      walletAddress: (await newWallet()).address
    });
    await assert.rejects(
      passes.issue(admin, community.id, {
        passDefinitionId: def.id,
        memberId: other.id
      }),
      (e: unknown) => isAppError(e, "CONFLICT")
    );

    // Existing pass remains inspectable and valid.
    const fetched = await passes.getById(admin, community.id, pass.id);
    assert.equal(fetched.state, "active");
    assert.equal(fetched.validity.valid, true);

    // Reactivation restores issuance.
    await definitions.update(admin, community.id, def.id, {
      state: "active"
    });
    const renewed = await members.onboard(admin, community.id, {
      walletAddress: (await newWallet()).address
    });
    const pass2 = await passes.issue(admin, community.id, {
      passDefinitionId: def.id,
      memberId: renewed.id
    });
    assert.equal(pass2.state, "active");
  });

  // 7-8. Duplicate issuance behaviour, sequential and concurrent.
  it("enforces the duplicate policy sequentially and under concurrency", async () => {
    const { admin, community, holder } = await seed();
    const def = await seedDefinition(admin, community.id);

    const first = await passes.issue(admin, community.id, {
      passDefinitionId: def.id,
      memberId: holder.id
    });
    await assert.rejects(
      passes.issue(admin, community.id, {
        passDefinitionId: def.id,
        memberId: holder.id
      }),
      (e: unknown) => isAppError(e, "CONFLICT")
    );

    // Concurrent duplicate issuance for a second member: exactly one
    // wins; the loser gets CONFLICT — never two live credentials.
    const holder2 = await members.onboard(admin, community.id, {
      walletAddress: (await newWallet()).address
    });
    const results = await Promise.allSettled([
      passes.issue(admin, community.id, {
        passDefinitionId: def.id,
        memberId: holder2.id
      }),
      passes.issue(admin, community.id, {
        passDefinitionId: def.id,
        memberId: holder2.id
      })
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.ok(
      isAppError(
        (rejected[0] as PromiseRejectedResult).reason,
        "CONFLICT"
      )
    );
    const live = await prisma.pass.count({
      where: {
        communityId: community.id,
        memberId: holder2.id,
        passDefinitionId: def.id,
        state: { not: "revoked" }
      }
    });
    assert.equal(live, 1);
    assert.ok(first.id);
  });

  // 9. Concurrent issuance vs membership suspension.
  it("serialises issuance against membership suspension", async () => {
    const { admin, community, holder } = await seed();
    const def = await seedDefinition(admin, community.id);

    const [issueResult, suspendResult] = await Promise.allSettled([
      passes.issue(admin, community.id, {
        passDefinitionId: def.id,
        memberId: holder.id
      }),
      members.updateMembership(admin, community.id, holder.id, {
        state: "suspended"
      })
    ]);

    const passCount = await prisma.pass.count({
      where: { communityId: community.id, memberId: holder.id }
    });
    // Both orderings are valid; the invariant is that they cannot
    // interleave: either the pass was issued before suspension (and is
    // now operationally unusable) or issuance was rejected.
    if (issueResult.status === "fulfilled") {
      assert.equal(passCount, 1);
      const row = await prisma.pass.findFirstOrThrow({
        where: { communityId: community.id, memberId: holder.id }
      });
      const view = await passes.getById(admin, community.id, row.id);
      assert.equal(view.validity.valid, false);
      assert.equal(view.validity.reason, "MEMBERSHIP_INACTIVE");
    } else {
      assert.ok(isAppError(issueResult.reason, "CONFLICT"));
      assert.equal(passCount, 0);
    }
    assert.equal(suspendResult.status, "fulfilled");
  });

  // 10. Concurrent issuance vs definition deactivation.
  it("serialises issuance against definition deactivation", async () => {
    const { admin, community, holder } = await seed();
    const def = await seedDefinition(admin, community.id);

    const [issueResult] = await Promise.allSettled([
      passes.issue(admin, community.id, {
        passDefinitionId: def.id,
        memberId: holder.id
      }),
      definitions.update(admin, community.id, def.id, {
        state: "inactive"
      })
    ]);

    const stored = await prisma.passDefinition.findUniqueOrThrow({
      where: { id: def.id }
    });
    assert.equal(stored.state, "inactive");
    const passCount = await prisma.pass.count({
      where: { communityId: community.id, memberId: holder.id }
    });
    if (issueResult.status === "fulfilled") {
      // Issuance committed before deactivation — legitimate: the pass
      // exists and remains valid (deactivation never revokes).
      assert.equal(passCount, 1);
    } else {
      assert.ok(isAppError(issueResult.reason, "CONFLICT"));
      assert.equal(passCount, 0);
    }
  });

  // 11. Concurrent permission revocation during issuance.
  it("serialises issuance against permission revocation", async () => {
    const { admin, community, holder, adminWallet } = await seed();
    const def = await seedDefinition(admin, community.id);

    // Second admin whose ONLY authority is passes:manage via a
    // dedicated role — revoking that role mid-issuance must be safe.
    const limitedWallet = await newWallet();
    const limitedMember = await members.onboard(admin, community.id, {
      walletAddress: limitedWallet.address
    });
    const managerRole = await roles.create(admin, community.id, {
      name: "pass-manager",
      description: null,
      permissions: ["passes:manage"]
    });
    await roles.assign(admin, community.id, limitedMember.id, {
      roleId: managerRole.id
    });
    const limited = principalFor(limitedWallet);

    const [issueResult, removeResult] = await Promise.allSettled([
      passes.issue(limited, community.id, {
        passDefinitionId: def.id,
        memberId: holder.id
      }),
      roles.remove(admin, community.id, managerRole.id)
    ]);

    const passCount = await prisma.pass.count({
      where: { communityId: community.id, memberId: holder.id }
    });
    if (issueResult.status === "fulfilled") {
      // Issuance won the lock race: the pass exists, issued under
      // authority that was valid at commit time.
      assert.equal(passCount, 1);
    } else {
      // Permission was revoked first: concealed denial or conflict.
      assert.ok(
        isAppError(issueResult.reason, "RESOURCE_NOT_FOUND") ||
          isAppError(issueResult.reason, "CONFLICT")
      );
      assert.equal(passCount, 0);
    }
    assert.equal(removeResult.status, "fulfilled");
    void adminWallet;
  });

  // 12. Concurrent suspension and revocation of the same Pass.
  it("serialises concurrent suspension and revocation", async () => {
    const { admin, community, holder } = await seed();
    const def = await seedDefinition(admin, community.id);
    const pass = await passes.issue(admin, community.id, {
      passDefinitionId: def.id,
      memberId: holder.id
    });

    await Promise.allSettled([
      passes.setState(admin, community.id, pass.id, { state: "suspended" }),
      passes.setState(admin, community.id, pass.id, { state: "revoked" })
    ]);

    const stored = await prisma.pass.findUniqueOrThrow({
      where: { id: pass.id }
    });
    // Revocation always wins: it is reachable from both active and
    // suspended, while suspension is impossible once revoked.
    assert.equal(stored.state, "revoked");
    assert.ok(stored.revokedAt instanceof Date);
  });

  // 13. Transaction rollback: failed issuance leaves no records.
  it("rolls back failed issuance completely", async () => {
    const { admin, community, holder, holderWallet } = await seed();
    const def = await seedDefinition(admin, community.id);
    const before = await prisma.pass.count({
      where: { communityId: community.id }
    });

    await assert.rejects(
      passes.issue(admin, community.id, {
        passDefinitionId: def.id,
        memberId: "member-does-not-exist"
      }),
      (e: unknown) => isAppError(e, "RESOURCE_NOT_FOUND")
    );
    await assert.rejects(
      passes.issue(admin, community.id, {
        passDefinitionId: def.id,
        memberId: holder.id,
        expiresAt: new Date(Date.now() - 1000).toISOString()
      }),
      (e: unknown) => isAppError(e, "VALIDATION_FAILED")
    );

    const after = await prisma.pass.count({
      where: { communityId: community.id }
    });
    assert.equal(after, before);
    // Holder-scoped listing confirms nothing leaked.
    const mine = await passes.listMine(principalFor(holderWallet), {});
    assert.equal(mine.items.length, 0);
  });

  // 14. Historical credential retention.
  it("retains revoked credentials with full history", async () => {
    const { admin, community, holder } = await seed();
    const def = await seedDefinition(admin, community.id);
    const pass = await passes.issue(admin, community.id, {
      passDefinitionId: def.id,
      memberId: holder.id
    });
    await passes.setState(admin, community.id, pass.id, {
      state: "revoked"
    });

    const stored = await prisma.pass.findUniqueOrThrow({
      where: { id: pass.id }
    });
    assert.equal(stored.state, "revoked");
    assert.ok(stored.revokedAt);
    assert.ok(stored.issuedAt);
    assert.ok(stored.validFrom);

    const view = await passes.getById(admin, community.id, pass.id);
    assert.equal(view.state, "revoked");
    assert.equal(view.validity.reason, "REVOKED");

    // Holder still sees the historical credential.
    const mine = await prisma.pass.findMany({
      where: { memberId: holder.id }
    });
    assert.equal(mine.length, 1);
  });

  // 15. Holder-scoped pagination.
  it("scopes holder listing to the caller's wallet with pagination", async () => {
    const { admin, community, holder, holderWallet } = await seed();
    const def = await seedDefinition(admin, community.id);
    const def2 = await seedDefinition(admin, community.id, { name: "D2" });

    await passes.issue(admin, community.id, {
      passDefinitionId: def.id,
      memberId: holder.id
    });
    // Second pass for the same member needs a different definition
    // (one live pass per definition).
    await passes.issue(admin, community.id, {
      passDefinitionId: def2.id,
      memberId: holder.id
    });
    // A pass held by someone else must not appear.
    const other = await members.onboard(admin, community.id, {
      walletAddress: (await newWallet()).address
    });
    await passes.issue(admin, community.id, {
      passDefinitionId: def.id,
      memberId: other.id
    });

    const principal = principalFor(holderWallet);
    const page1 = await passes.listMine(principal, { limit: 1 });
    assert.equal(page1.items.length, 1);
    assert.ok(page1.nextCursor);
    const page2 = await passes.listMine(principal, {
      limit: 1,
      cursor: page1.nextCursor!
    });
    assert.equal(page2.items.length, 1);
    assert.equal(page2.nextCursor, null);
    for (const item of [...page1.items, ...page2.items]) {
      assert.equal(item.memberId, holder.id);
      assert.equal(item.communityId, community.id);
    }
  });

  // 16. Persistence across database reconnect.
  it("persists passes across a database reconnect", async () => {
    const { admin, community, holder } = await seed();
    const def = await seedDefinition(admin, community.id);
    const pass = await passes.issue(admin, community.id, {
      passDefinitionId: def.id,
      memberId: holder.id
    });

    await prisma.$disconnect();
    const reconnected = new PrismaClient({
      datasources: { db: { url: TEST_DATABASE_URL } }
    });
    try {
      const row = await reconnected.pass.findUniqueOrThrow({
        where: { id: pass.id }
      });
      assert.equal(row.communityId, community.id);
      assert.equal(row.state, "active");
    } finally {
      await reconnected.$disconnect();
      // Restore the suite client for subsequent tests/cleanup.
      prisma = new PrismaClient({
        datasources: { db: { url: TEST_DATABASE_URL } }
      });
    }
  });

  // 17. Migration upgrade compatibility.
  it("records the Phase 07 migration as applied", async () => {
    const rows = await prisma.$queryRaw<
      { migration_name: string; finished_at: Date | null }[]
    >`SELECT "migration_name", "finished_at" FROM "_prisma_migrations"`;
    const phase07 = rows.find(
      (r) =>
        r.migration_name.includes("phase07_pass_lifecycle") &&
        r.finished_at !== null
    );
    assert.ok(phase07, "phase07 migration must be applied");
  });

  // Validity service integration: membership suspension affects pass
  // validity without rewriting the credential.
  it("derives operational validity from membership without rewriting passes", async () => {
    const { admin, community, holder } = await seed();
    const def = await seedDefinition(admin, community.id);
    const pass = await passes.issue(admin, community.id, {
      passDefinitionId: def.id,
      memberId: holder.id
    });

    await members.updateMembership(admin, community.id, holder.id, {
      state: "suspended"
    });
    const during = await passes.getById(admin, community.id, pass.id);
    assert.equal(during.validity.valid, false);
    assert.equal(during.validity.reason, "MEMBERSHIP_INACTIVE");
    // The persisted Pass record is untouched.
    const row = await prisma.pass.findUniqueOrThrow({
      where: { id: pass.id }
    });
    assert.equal(row.state, "active");

    await members.updateMembership(admin, community.id, holder.id, {
      state: "active"
    });
    const after = await passes.getById(admin, community.id, pass.id);
    assert.equal(after.validity.valid, true);
  });

  // Controlled-clock validity boundary checks against real rows.
  it("evaluates validity deterministically at interval boundaries", async () => {
    const { admin, community, holder } = await seed();
    const validFrom = new Date(Date.now() - 60_000);
    const expiresAt = new Date(Date.now() + 60_000);
    const def = await seedDefinition(admin, community.id);
    const pass = await passes.issue(admin, community.id, {
      passDefinitionId: def.id,
      memberId: holder.id,
      validFrom: validFrom.toISOString(),
      expiresAt: expiresAt.toISOString()
    });
    const row = await prisma.pass.findUniqueOrThrow({
      where: { id: pass.id },
      include: { member: { include: { membership: true } } }
    });

    const membership = row.member.membership;
    assert.deepEqual(
      evaluatePassValidity({
        state: row.state,
        validFrom: row.validFrom,
        expiresAt: row.expiresAt,
        now: new Date(validFrom.getTime() - 1),
        membership
      }),
      { valid: false, reason: "NOT_YET_VALID" }
    );
    assert.deepEqual(
      evaluatePassValidity({
        state: row.state,
        validFrom: row.validFrom,
        expiresAt: row.expiresAt,
        now: new Date(expiresAt.getTime()),
        membership
      }),
      { valid: false, reason: "EXPIRED" }
    );
    assert.deepEqual(
      evaluatePassValidity({
        state: row.state,
        validFrom: row.validFrom,
        expiresAt: row.expiresAt,
        now: new Date(),
        membership
      }),
      { valid: true, reason: null }
    );
  });
});
