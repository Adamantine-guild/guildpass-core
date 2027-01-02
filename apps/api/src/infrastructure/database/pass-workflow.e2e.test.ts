import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { Keypair, Networks } from "@stellar/stellar-sdk";
import { PrismaClient } from "@prisma/client";
import { buildApp } from "../../app.js";
import { createServices } from "../../container.js";
import { testAuthConfig, signChallenge } from "../../testing/stellar.js";
import { applyTestMigrations } from "../../testing/apply-migrations.js";
import {
  TEST_DATABASE_URL,
  describePostgresIntegration
} from "../../testing/postgres-integration.js";
import type { FastifyInstance } from "fastify";

/**
 * Phase 07 end-to-end Pass workflow: the complete credential lifecycle
 * over real HTTP against a REAL disposable PostgreSQL database — no
 * mocked auth, service or persistence boundaries.
 *
 *   A authenticates → creates community → B authenticates → onboarded →
 *   A defines a Pass → issues it to B → B inspects self-service →
 *   B denied issuance → C denied visibility → suspend → resume →
 *   membership suspension degrades validity → restoration → revoke
 *   (terminal) → definition deactivation blocks new issuance →
 *   historical credentials remain inspectable.
 */
// Dedicated random-per-process keypairs — never share wallet rows with
// other suites on the same test database.
const PASS_E2E_KEYPAIR_A = Keypair.random();
const PASS_E2E_KEYPAIR_B = Keypair.random();
const PASS_E2E_KEYPAIR_C = Keypair.random();

describePostgresIntegration(
  "Pass workflow — end-to-end (HTTP + PostgreSQL)",
  () => {
    let app: FastifyInstance;
    let prisma: PrismaClient;
    const createdCommunityIds: string[] = [];
    const walletAddresses = new Set<string>([
      PASS_E2E_KEYPAIR_A.publicKey(),
      PASS_E2E_KEYPAIR_B.publicKey(),
      PASS_E2E_KEYPAIR_C.publicKey()
    ]);

    before(async () => {
      applyTestMigrations();
      prisma = new PrismaClient({
        datasources: { db: { url: TEST_DATABASE_URL } }
      });
      const services = createServices(prisma, testAuthConfig());
      app = buildApp({ database: prisma, services });
      await app.ready();
    });

    after(async () => {
      await app.close();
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
        where: { address: { in: [...walletAddresses] } }
      });
      await prisma.authChallenge.deleteMany({
        where: { accountAddress: { in: [...walletAddresses] } }
      });
      await prisma.$disconnect();
    });

    async function authenticate(keypair: Keypair): Promise<string> {
      const challenge = await app.inject({
        method: "GET",
        url: `/auth?account=${keypair.publicKey()}&home_domain=auth.test.guildpass`
      });
      assert.equal(challenge.statusCode, 200, challenge.body);
      const { transaction } = challenge.json() as { transaction: string };
      const signed = signChallenge(transaction, keypair);
      const verified = await app.inject({
        method: "POST",
        url: "/auth",
        payload: { transaction: signed }
      });
      assert.equal(verified.statusCode, 200, verified.body);
      return (verified.json() as { token: string }).token;
    }

    function call(
      token: string,
      method: "GET" | "POST" | "PATCH" | "DELETE",
      url: string,
      payload?: unknown
    ) {
      return app.inject({
        method,
        url,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json"
        },
        ...(payload !== undefined ? { payload: payload as object } : {})
      });
    }

    it("completes the full pass lifecycle workflow", async () => {
      // 1-2. Wallet A authenticates and creates the community.
      const tokenA = await authenticate(PASS_E2E_KEYPAIR_A);
      const create = await call(tokenA, "POST", "/v1/communities", {
        name: "Pass E2E Guild",
        slug: `pass-e2e-${Date.now().toString(36)}`
      });
      assert.equal(create.statusCode, 201, create.body);
      const community = create.json() as { id: string };
      createdCommunityIds.push(community.id);
      const base = `/v1/communities/${community.id}`;

      // 3-4. Wallet B authenticates; A onboards B's wallet.
      const tokenB = await authenticate(PASS_E2E_KEYPAIR_B);
      const onboard = await call(tokenA, "POST", `${base}/members`, {
        walletAddress: PASS_E2E_KEYPAIR_B.publicKey()
      });
      assert.equal(onboard.statusCode, 201, onboard.body);
      const memberB = onboard.json() as {
        id: string;
        membership: { state: string };
      };
      assert.equal(memberB.membership.state, "active");

      // 5. A defines a Pass.
      const defRes = await call(tokenA, "POST", `${base}/pass-definitions`, {
        name: "Premium Member",
        description: "Premium community credential",
        defaultValiditySeconds: 30 * 24 * 3600
      });
      assert.equal(defRes.statusCode, 201, defRes.body);
      const definition = defRes.json() as {
        id: string;
        state: string;
        defaultValiditySeconds: number | null;
      };
      assert.equal(definition.state, "active");
      assert.equal(definition.defaultValiditySeconds, 30 * 24 * 3600);

      // 6. A issues the Pass to B's Member record.
      const issue = await call(tokenA, "POST", `${base}/passes`, {
        passDefinitionId: definition.id,
        memberId: memberB.id
      });
      assert.equal(issue.statusCode, 201, issue.body);
      const pass = issue.json() as {
        id: string;
        memberId: string;
        state: string;
        expiresAt: string | null;
        validity: { valid: boolean; reason: string | null };
      };
      assert.equal(pass.memberId, memberB.id);
      assert.equal(pass.state, "active");
      assert.ok(pass.expiresAt, "definition default must set expiry");
      assert.deepEqual(pass.validity, { valid: true, reason: null });

      // 7. The issued credential exists in PostgreSQL.
      const row = await prisma.pass.findUniqueOrThrow({
        where: { id: pass.id }
      });
      assert.equal(row.communityId, community.id);
      assert.equal(row.passDefinitionId, definition.id);
      assert.equal(row.memberId, memberB.id);
      assert.ok(row.issuedByMemberId);
      assert.equal(row.state, "active");

      // 8. Community-wide issued Pass listing (admin).
      const list = await call(tokenA, "GET", `${base}/passes`);
      assert.equal(list.statusCode, 200, list.body);
      const listed = (list.json() as { items: Array<{ id: string }> }).items;
      assert.ok(listed.some((p) => p.id === pass.id));

      // 9. Authorised administrator retrieves the Pass directly.
      const adminGet = await call(tokenA, "GET", `${base}/passes/${pass.id}`);
      assert.equal(adminGet.statusCode, 200, adminGet.body);
      assert.equal(
        (adminGet.json() as { validity: { valid: boolean } }).validity.valid,
        true
      );

      // 10. Holder self-service: B sees exactly its own credential.
      const mine = await call(tokenB, "GET", "/v1/me/passes");
      assert.equal(mine.statusCode, 200, mine.body);
      const mineItems = (mine.json() as {
        items: Array<{ id: string; memberId: string }>;
      }).items;
      assert.equal(mineItems.length, 1);
      assert.equal(mineItems[0]!.id, pass.id);
      assert.equal(mineItems[0]!.memberId, memberB.id);

      // 11. B cannot issue additional Passes without permission.
      const bIssue = await call(tokenB, "POST", `${base}/passes`, {
        passDefinitionId: definition.id,
        memberId: memberB.id
      });
      assert.equal(bIssue.statusCode, 404, bIssue.body);

      // 12-13. Wallet C authenticates and cannot inspect B's credential.
      const tokenC = await authenticate(PASS_E2E_KEYPAIR_C);
      const cGet = await call(tokenC, "GET", `${base}/passes/${pass.id}`);
      assert.equal(cGet.statusCode, 404, cGet.body);
      const cMine = await call(tokenC, "GET", "/v1/me/passes");
      assert.equal(cMine.statusCode, 200, cMine.body);
      assert.equal(
        (cMine.json() as { items: unknown[] }).items.length,
        0,
        "C must not see B's credential"
      );

      // 14-15. Suspend the Pass; validity reports it unusable.
      const suspend = await call(
        tokenA,
        "PATCH",
        `${base}/passes/${pass.id}/state`,
        { state: "suspended" }
      );
      assert.equal(suspend.statusCode, 200, suspend.body);
      const suspendedView = suspend.json() as {
        state: string;
        validity: { valid: boolean; reason: string | null };
      };
      assert.equal(suspendedView.state, "suspended");
      assert.deepEqual(suspendedView.validity, {
        valid: false,
        reason: "SUSPENDED"
      });

      // 16-17. Resume the Pass; validity is restored.
      const resume = await call(
        tokenA,
        "PATCH",
        `${base}/passes/${pass.id}/state`,
        { state: "active" }
      );
      assert.equal(resume.statusCode, 200, resume.body);
      assert.deepEqual(
        (resume.json() as { validity: { valid: boolean } }).validity,
        { valid: true, reason: null }
      );

      // 18-19. Suspend B's Membership; the Pass becomes operationally
      // unusable WITHOUT rewriting the credential record.
      const suspendMember = await call(
        tokenA,
        "PATCH",
        `${base}/members/${memberB.id}/membership`,
        { state: "suspended" }
      );
      assert.equal(suspendMember.statusCode, 200, suspendMember.body);
      const degraded = await call(tokenA, "GET", `${base}/passes/${pass.id}`);
      assert.equal(degraded.statusCode, 200, degraded.body);
      const degradedView = degraded.json() as {
        state: string;
        validity: { valid: boolean; reason: string | null };
      };
      assert.equal(degradedView.state, "active");
      assert.deepEqual(degradedView.validity, {
        valid: false,
        reason: "MEMBERSHIP_INACTIVE"
      });

      // 20-21. Restore the Membership; the Pass follows its own
      // independent lifecycle and validity rules.
      const restoreMember = await call(
        tokenA,
        "PATCH",
        `${base}/members/${memberB.id}/membership`,
        { state: "active" }
      );
      assert.equal(restoreMember.statusCode, 200, restoreMember.body);
      const restored = await call(tokenA, "GET", `${base}/passes/${pass.id}`);
      assert.deepEqual(
        (restored.json() as { validity: { valid: boolean } }).validity,
        { valid: true, reason: null }
      );

      // 22-23. Revoke the Pass; revocation is terminal.
      const revoke = await call(
        tokenA,
        "PATCH",
        `${base}/passes/${pass.id}/state`,
        { state: "revoked" }
      );
      assert.equal(revoke.statusCode, 200, revoke.body);
      const revokedView = revoke.json() as {
        state: string;
        revokedAt: string | null;
        validity: { valid: boolean; reason: string | null };
      };
      assert.equal(revokedView.state, "revoked");
      assert.ok(revokedView.revokedAt);
      assert.deepEqual(revokedView.validity, {
        valid: false,
        reason: "REVOKED"
      });

      const resurrect = await call(
        tokenA,
        "PATCH",
        `${base}/passes/${pass.id}/state`,
        { state: "active" }
      );
      assert.equal(resurrect.statusCode, 409, resurrect.body);
      assert.equal(
        (resurrect.json() as { error: { code: string } }).error.code,
        "CONFLICT"
      );

      // 24-25. Deactivate the definition; new issuance is rejected but
      // the historical credential remains inspectable.
      const deactivate = await call(
        tokenA,
        "PATCH",
        `${base}/pass-definitions/${definition.id}`,
        { state: "inactive" }
      );
      assert.equal(deactivate.statusCode, 200, deactivate.body);

      const other = await call(tokenA, "POST", `${base}/members`, {
        walletAddress: PASS_E2E_KEYPAIR_C.publicKey()
      });
      assert.equal(other.statusCode, 201, other.body);
      const blockedIssue = await call(tokenA, "POST", `${base}/passes`, {
        passDefinitionId: definition.id,
        memberId: (other.json() as { id: string }).id
      });
      assert.equal(blockedIssue.statusCode, 409, blockedIssue.body);

      // 26. Historical credentials remain inspectable.
      const historical = await call(tokenA, "GET", `${base}/passes/${pass.id}`);
      assert.equal(historical.statusCode, 200, historical.body);
      assert.equal(
        (historical.json() as { state: string }).state,
        "revoked"
      );
      const mineAfter = await call(tokenB, "GET", "/v1/me/passes");
      assert.equal(mineAfter.statusCode, 200, mineAfter.body);
      const mineAfterItems = (mineAfter.json() as {
        items: Array<{ id: string; validity: { reason: string | null } }>;
      }).items;
      assert.equal(mineAfterItems.length, 1);
      assert.equal(mineAfterItems[0]!.id, pass.id);
      assert.equal(mineAfterItems[0]!.validity.reason, "REVOKED");
    });
  }
);
