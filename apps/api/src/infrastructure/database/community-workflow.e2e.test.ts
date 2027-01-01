import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { Keypair, Networks } from "@stellar/stellar-sdk";
import { PrismaClient } from "@prisma/client";
import { buildApp } from "../../app.js";
import { createServices } from "../../container.js";
import {
  TEST_E2E_KEYPAIR_A,
  TEST_E2E_KEYPAIR_B,
  testAuthConfig,
  signChallenge
} from "../../testing/stellar.js";
import { applyTestMigrations } from "../../testing/apply-migrations.js";
import {
  TEST_DATABASE_URL,
  describePostgresIntegration
} from "../../testing/postgres-integration.js";
import type { FastifyInstance } from "fastify";

/**
 * Phase 05 end-to-end workflow test: the complete GuildPass business
 * path over real HTTP against a REAL disposable PostgreSQL database —
 * no mocked auth, service or persistence boundaries.
 *
 *   challenge → sign → token → /auth/me → create community →
 *   verify bootstrap rows → list → get → update → second wallet denied.
 */
describePostgresIntegration(
  "Community workflow — end-to-end (HTTP + PostgreSQL)",
  () => {
    let app: FastifyInstance;
    let prisma: PrismaClient;
    const createdCommunityIds: string[] = [];
    const walletAddresses = new Set<string>([
      TEST_E2E_KEYPAIR_A.publicKey(),
      TEST_E2E_KEYPAIR_B.publicKey()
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
      // Sessions are stateless JWTs — nothing to clean up. Auth
      // challenges are keyed by account address.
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
      const { transaction, network_passphrase } = challenge.json() as {
        transaction: string;
        network_passphrase: string;
      };
      assert.equal(network_passphrase, Networks.TESTNET);

      const signed = signChallenge(transaction, keypair);
      const verified = await app.inject({
        method: "POST",
        url: "/auth",
        payload: { transaction: signed }
      });
      assert.equal(verified.statusCode, 200, verified.body);
      return (verified.json() as { token: string }).token;
    }

    it("completes the full authenticated Community workflow", async () => {
      // 1-5. Challenge → sign → token for wallet A.
      const tokenA = await authenticate(TEST_E2E_KEYPAIR_A);

      // 6. Resolve the authenticated principal.
      const me = await app.inject({
        method: "GET",
        url: "/auth/me",
        headers: { authorization: `Bearer ${tokenA}` }
      });
      assert.equal(me.statusCode, 200, me.body);
      const principal = me.json() as { walletId: string; account: string };
      assert.equal(principal.account, TEST_E2E_KEYPAIR_A.publicKey());

      // 7. Create a Community with the access token.
      const create = await app.inject({
        method: "POST",
        url: "/v1/communities",
        headers: {
          authorization: `Bearer ${tokenA}`,
          "content-type": "application/json"
        },
        payload: { name: "E2E Guild", slug: `e2e-${Date.now().toString(36)}` }
      });
      assert.equal(create.statusCode, 201, create.body);
      const community = create.json() as {
        id: string;
        name: string;
        slug: string;
        createdAt: string;
        updatedAt: string;
      };
      createdCommunityIds.push(community.id);
      assert.ok(community.id);
      assert.equal(typeof community.createdAt, "string");

      // 8. Verify the initial administrator records in PostgreSQL.
      const member = await prisma.member.findFirstOrThrow({
        where: { communityId: community.id, walletId: principal.walletId },
        include: { membership: true, roleAssignments: true }
      });
      assert.equal(member.membership?.state, "active");
      assert.equal(member.roleAssignments.length, 1);
      const role = await prisma.roleDefinition.findUniqueOrThrow({
        where: { id: member.roleAssignments[0].roleDefinitionId }
      });
      assert.equal(role.communityId, community.id);
      assert.ok(role.permissions.includes("community:read"));
      assert.ok(role.permissions.includes("community:update"));

      // 9. List the wallet's communities — must contain exactly ours.
      const list = await app.inject({
        method: "GET",
        url: "/v1/communities",
        headers: { authorization: `Bearer ${tokenA}` }
      });
      assert.equal(list.statusCode, 200, list.body);
      const page = list.json() as {
        items: Array<{ id: string }>;
        nextCursor: string | null;
      };
      assert.ok(page.items.some((i) => i.id === community.id));

      // 10. Retrieve the community.
      const get = await app.inject({
        method: "GET",
        url: `/v1/communities/${community.id}`,
        headers: { authorization: `Bearer ${tokenA}` }
      });
      assert.equal(get.statusCode, 200, get.body);
      assert.equal((get.json() as { id: string }).id, community.id);

      // 11. Update metadata as the owner.
      const patch = await app.inject({
        method: "PATCH",
        url: `/v1/communities/${community.id}`,
        headers: {
          authorization: `Bearer ${tokenA}`,
          "content-type": "application/json"
        },
        payload: { name: "E2E Guild Renamed" }
      });
      assert.equal(patch.statusCode, 200, patch.body);
      assert.equal((patch.json() as { name: string }).name, "E2E Guild Renamed");

      // 12-14. Second wallet: authenticate, then verify denial.
      const tokenB = await authenticate(TEST_E2E_KEYPAIR_B);
      const meB = await app.inject({
        method: "GET",
        url: "/auth/me",
        headers: { authorization: `Bearer ${tokenB}` }
      });
      assert.equal(meB.statusCode, 200);

      for (const [method, url, payload] of [
        ["GET", `/v1/communities/${community.id}`, undefined],
        [
          "PATCH",
          `/v1/communities/${community.id}`,
          { name: "Hijacked" }
        ]
      ] as const) {
        const res = await app.inject({
          method,
          url,
          headers: {
            authorization: `Bearer ${tokenB}`,
            "content-type": "application/json"
          },
          ...(payload ? { payload } : {})
        });
        assert.equal(res.statusCode, 404, `${method} ${url}: ${res.body}`);
      }

      const listB = await app.inject({
        method: "GET",
        url: "/v1/communities",
        headers: { authorization: `Bearer ${tokenB}` }
      });
      assert.equal(listB.statusCode, 200);
      const pageB = listB.json() as { items: Array<{ id: string }> };
      assert.ok(!pageB.items.some((i) => i.id === community.id));
    });
  }
);
