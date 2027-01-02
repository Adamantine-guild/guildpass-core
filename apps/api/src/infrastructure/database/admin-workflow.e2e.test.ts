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
 * Phase 06 end-to-end administrative workflow: the complete member /
 * membership / role management path over real HTTP against a REAL
 * disposable PostgreSQL database — no mocked auth, service or
 * persistence boundaries.
 *
 *   A authenticates → creates community → verifies owner role →
 *   B authenticates → onboarded → limited role assigned → scoped
 *   access verified → escalation denied → additional role granted →
 *   suspension → reactivation → assignment removal → last-admin
 *   protection → C verifies cross-community isolation.
 */
// Dedicated random-per-process keypairs. The Phase 05 community
// workflow suite authenticates TEST_E2E_KEYPAIR_A/B on the SAME test
// database and deletes those wallet rows in its cleanup — sharing
// them lets a parallel suite invalidate this suite's tokens mid-run.
const ADMIN_E2E_KEYPAIR_A = Keypair.random();
const ADMIN_E2E_KEYPAIR_B = Keypair.random();
const ADMIN_E2E_KEYPAIR_C = Keypair.random();

describePostgresIntegration(
  "Admin workflow — end-to-end (HTTP + PostgreSQL)",
  () => {
    let app: FastifyInstance;
    let prisma: PrismaClient;
    const createdCommunityIds: string[] = [];
    const walletAddresses = new Set<string>([
      ADMIN_E2E_KEYPAIR_A.publicKey(),
      ADMIN_E2E_KEYPAIR_B.publicKey(),
      ADMIN_E2E_KEYPAIR_C.publicKey()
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

    it("completes the full administrative workflow", async () => {
      // 1-3. Wallet A authenticates and creates Community A, then
      // verifies its administrative role.
      const tokenA = await authenticate(ADMIN_E2E_KEYPAIR_A);
      const create = await call(tokenA, "POST", "/v1/communities", {
        name: "Admin E2E Guild",
        slug: `admin-e2e-${Date.now().toString(36)}`
      });
      assert.equal(create.statusCode, 201, create.body);
      const community = create.json() as { id: string };
      createdCommunityIds.push(community.id);
      const base = `/v1/communities/${community.id}`;

      const rolesA = await call(tokenA, "GET", `${base}/roles`);
      assert.equal(rolesA.statusCode, 200, rolesA.body);
      const ownerRole = (rolesA.json() as {
        items: Array<{ name: string; permissions: string[] }>;
      }).items.find((r) => r.name === "owner");
      assert.ok(ownerRole, "owner role must exist");
      for (const p of [
        "community:read",
        "members:manage",
        "roles:manage"
      ]) {
        assert.ok(ownerRole.permissions.includes(p), `owner lacks ${p}`);
      }

      // 4-5. Wallet B authenticates, then A onboards B's wallet.
      const tokenB = await authenticate(ADMIN_E2E_KEYPAIR_B);
      const onboard = await call(tokenA, "POST", `${base}/members`, {
        walletAddress: ADMIN_E2E_KEYPAIR_B.publicKey()
      });
      assert.equal(onboard.statusCode, 201, onboard.body);
      const memberB = onboard.json() as {
        id: string;
        membership: { state: string };
      };
      assert.equal(memberB.membership.state, "active");

      // 6. Member list contains both members.
      const members = await call(tokenA, "GET", `${base}/members`);
      assert.equal(members.statusCode, 200, members.body);
      const memberItems = (members.json() as {
        items: Array<{ id: string; wallet: { address: string } }>;
      }).items;
      assert.equal(memberItems.length, 2);
      assert.ok(
        memberItems.some(
          (m) => m.wallet.address === ADMIN_E2E_KEYPAIR_B.publicKey()
        )
      );

      // 7-8. Create a limited role and assign it to B.
      const role = await call(tokenA, "POST", `${base}/roles`, {
        name: "helper",
        description: "Read-only helper",
        permissions: ["members:read", "roles:read"]
      });
      assert.equal(role.statusCode, 201, role.body);
      const helperRole = role.json() as { id: string };

      const assign = await call(
        tokenA,
        "POST",
        `${base}/members/${memberB.id}/roles`,
        { roleId: helperRole.id }
      );
      assert.equal(assign.statusCode, 201, assign.body);

      // 9-11. B can read members/roles but every administrative
      // mutation is denied (concealed as 404).
      const bListMembers = await call(tokenB, "GET", `${base}/members`);
      assert.equal(bListMembers.statusCode, 200, bListMembers.body);
      const bListRoles = await call(tokenB, "GET", `${base}/roles`);
      assert.equal(bListRoles.statusCode, 200, bListRoles.body);

      const deniedOps: Array<() => ReturnType<typeof call>> = [
        () =>
          call(tokenB, "POST", `${base}/members`, {
            walletAddress: ADMIN_E2E_KEYPAIR_C.publicKey()
          }),
        () =>
          call(tokenB, "POST", `${base}/roles`, {
            name: "sneaky",
            permissions: ["members:read"]
          }),
        () =>
          call(
            tokenB,
            "PATCH",
            `${base}/members/${memberB.id}/membership`,
            { state: "suspended" }
          ),
        () =>
          call(tokenB, "POST", `${base}/members/${memberB.id}/roles`, {
            roleId: helperRole.id
          })
      ];
      for (const op of deniedOps) {
        const res = await op();
        assert.equal(res.statusCode, 404, res.body);
        assert.equal(
          (res.json() as { error: { code: string } }).error.code,
          "RESOURCE_NOT_FOUND"
        );
      }

      // 12-13. Grant B an additional permitted role (community:read);
      // the change takes effect on the very next request.
      const readerRole = await call(tokenA, "POST", `${base}/roles`, {
        name: "reader",
        permissions: ["community:read"]
      });
      assert.equal(readerRole.statusCode, 201, readerRole.body);
      const assignReader = await call(
        tokenA,
        "POST",
        `${base}/members/${memberB.id}/roles`,
        { roleId: (readerRole.json() as { id: string }).id }
      );
      assert.equal(assignReader.statusCode, 201, assignReader.body);

      const bCommunities = await call(tokenB, "GET", "/v1/communities");
      assert.equal(bCommunities.statusCode, 200, bCommunities.body);
      assert.ok(
        (bCommunities.json() as { items: Array<{ id: string }> }).items.some(
          (c) => c.id === community.id
        ),
        "new permission must take effect immediately"
      );

      // 14-15. Suspend B's membership; B loses all community access.
      const suspend = await call(
        tokenA,
        "PATCH",
        `${base}/members/${memberB.id}/membership`,
        { state: "suspended" }
      );
      assert.equal(suspend.statusCode, 200, suspend.body);
      assert.equal(
        (suspend.json() as { state: string }).state,
        "suspended"
      );

      const bDuringSuspension = await call(tokenB, "GET", `${base}/members`);
      assert.equal(bDuringSuspension.statusCode, 404, bDuringSuspension.body);
      const bListDuringSuspension = await call(tokenB, "GET", "/v1/communities");
      assert.ok(
        !(bListDuringSuspension.json() as { items: Array<{ id: string }> })
          .items.some((c) => c.id === community.id),
        "suspended member must not see the community"
      );

      // 16. Reactivate B's membership.
      const reactivate = await call(
        tokenA,
        "PATCH",
        `${base}/members/${memberB.id}/membership`,
        { state: "active" }
      );
      assert.equal(reactivate.statusCode, 200, reactivate.body);
      const bBack = await call(tokenB, "GET", `${base}/members`);
      assert.equal(bBack.statusCode, 200, bBack.body);

      // 17-18. Remove B's role assignments; permissions are revoked.
      for (const roleId of [helperRole.id, (readerRole.json() as { id: string }).id]) {
        const unassign = await call(
          tokenA,
          "DELETE",
          `${base}/members/${memberB.id}/roles/${roleId}`
        );
        assert.equal(unassign.statusCode, 204, unassign.body);
      }
      const bAfterRevoke = await call(tokenB, "GET", `${base}/members`);
      assert.equal(bAfterRevoke.statusCode, 404, bAfterRevoke.body);
      const bCommunitiesAfter = await call(tokenB, "GET", "/v1/communities");
      assert.ok(
        !(bCommunitiesAfter.json() as { items: Array<{ id: string }> }).items.some(
          (c) => c.id === community.id
        ),
        "revoked roles must remove community visibility"
      );

      // 19-20. A attempts to remove the community's final effective
      // administrator (itself) — must be rejected.
      const meA = await call(tokenA, "GET", "/auth/me");
      const walletAId = (meA.json() as { walletId: string }).walletId;
      const memberA = await prisma.member.findFirstOrThrow({
        where: { communityId: community.id, walletId: walletAId }
      });
      const selfSuspend = await call(
        tokenA,
        "PATCH",
        `${base}/members/${memberA.id}/membership`,
        { state: "suspended" }
      );
      assert.equal(selfSuspend.statusCode, 409, selfSuspend.body);
      assert.equal(
        (selfSuspend.json() as { error: { code: string } }).error.code,
        "CONFLICT"
      );

      // 21. Wallet C authenticates and verifies cross-community
      // isolation: no visibility into Community A whatsoever.
      const tokenC = await authenticate(ADMIN_E2E_KEYPAIR_C);
      for (const [method, url] of [
        ["GET", `${base}/members`],
        ["GET", `${base}/roles`],
        ["GET", `${base}/members/${memberB.id}`]
      ] as const) {
        const res = await call(tokenC, method, url);
        assert.equal(res.statusCode, 404, `${method} ${url}: ${res.body}`);
      }
      const cCommunities = await call(tokenC, "GET", "/v1/communities");
      assert.ok(
        !(cCommunities.json() as { items: Array<{ id: string }> }).items.some(
          (c) => c.id === community.id
        )
      );
    });
  }
);
