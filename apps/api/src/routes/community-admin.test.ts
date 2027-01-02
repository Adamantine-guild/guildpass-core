import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import type { Keypair } from "@stellar/stellar-sdk";
import { buildApp } from "../app.js";
import type { DatabaseClient } from "../infrastructure/database/client.js";
import { MemberService } from "../modules/administration/member.service.js";
import { RoleService } from "../modules/administration/role.service.js";
import { CommunityService } from "../modules/communities/community.service.js";
import type { AppServices } from "../container.js";
import { AuthorisationService } from "../modules/authorisation/authorisation.service.js";
import { AuthenticationService } from "../modules/auth/authentication.service.js";
import { SessionService } from "../modules/auth/session.service.js";
import { WalletService } from "../modules/wallets/wallet.service.js";
import {
  TEST_CLIENT_KEYPAIR,
  TEST_OTHER_KEYPAIR,
  testAuthConfig,
  signChallenge
} from "../testing/stellar.js";
import {
  MemoryChallengeRepository,
  MemoryWalletRepository,
  InMemoryCommunityRepository,
  FakeAuthorisationRepository,
  InMemoryMemberRepository,
  InMemoryRoleRepository,
  InlineAdministrationUnitOfWork,
  activeMemberContext
} from "../testing/memory-repositories.js";
import { COMMUNITY_PERMISSIONS } from "../modules/authorisation/permissions.js";

const healthyDatabase: DatabaseClient = {
  $queryRaw: async () => [{ "?column?": 1 }]
};

const COMMUNITY = "comm-1";
const ALL_PERMS = [...COMMUNITY_PERMISSIONS];
const READ_ONLY = ["community:read", "members:read", "roles:read"];

interface Fixture {
  app: FastifyInstance;
  authzRepo: FakeAuthorisationRepository;
  members: InMemoryMemberRepository;
  roles: InMemoryRoleRepository;
  communityRepo: InMemoryCommunityRepository;
  walletRepo: MemoryWalletRepository;
}

function makeApp(): Fixture {
  const config = testAuthConfig();
  const challenges = new MemoryChallengeRepository();
  const walletRepo = new MemoryWalletRepository();
  const wallets = new WalletService(walletRepo);
  const sessions = new SessionService(config, wallets);
  const authentication = new AuthenticationService(
    config,
    challenges,
    wallets,
    sessions
  );

  const authzRepo = new FakeAuthorisationRepository();
  const members = new InMemoryMemberRepository();
  const roles = new InMemoryRoleRepository();
  members.linkRoles(roles);
  members.linkWallets(walletRepo);
  const communityRepo = new InMemoryCommunityRepository();
  const authorisation = new AuthorisationService(authzRepo);
  const uow = new InlineAdministrationUnitOfWork(
    authzRepo,
    members,
    roles,
    walletRepo
  );

  const services: AppServices = {
    community: new CommunityService(communityRepo),
    wallets,
    authentication,
    sessions,
    authorisation,
    members: new MemberService(members, uow, authorisation),
    roles: new RoleService(roles, members, uow, authorisation)
  };

  const app = buildApp({
    database: healthyDatabase,
    services
  });

  return { app, authzRepo, members, roles, communityRepo, walletRepo };
}

/** Real SEP-10 challenge flow → bearer token. */
async function tokenFor(
  app: FastifyInstance,
  keypair: Keypair = TEST_CLIENT_KEYPAIR
): Promise<{ token: string; walletId: string }> {
  const challenge = await app.inject({
    method: "GET",
    url: `/auth?account=${keypair.publicKey()}`
  });
  assert.equal(challenge.statusCode, 200);
  const signed = signChallenge(challenge.json().transaction, keypair);
  const auth = await app.inject({
    method: "POST",
    url: "/auth",
    payload: { transaction: signed }
  });
  assert.equal(auth.statusCode, 200);
  const { token, wallet } = auth.json();
  return { token, walletId: wallet.id };
}

function authHeaders(token: string) {
  return { authorization: `Bearer ${token}` };
}

/** Grants the token's wallet a permission set inside the community. */
function grant(
  fx: Fixture,
  walletId: string,
  permissions: string[],
  communityId = COMMUNITY
) {
  fx.authzRepo.set(communityId, walletId, activeMemberContext(permissions));
}

/** Seeds an owner role + admin member directly in the fakes. */
async function seedAdmin(fx: Fixture, walletId = "seed-admin") {
  const role = await fx.roles.create({
    communityId: COMMUNITY,
    name: "owner",
    description: null,
    permissions: [...ALL_PERMS]
  });
  const member = await fx.members.createWithMembership({
    communityId: COMMUNITY,
    walletId
  });
  await fx.roles.assignRole({
    communityId: COMMUNITY,
    memberId: member.id,
    roleDefinitionId: role.id
  });
  return { role, member };
}

describe("Community admin API — authentication", () => {
  it("requires bearer auth on every admin endpoint", async () => {
    const fx = makeApp();
    const cases: Array<{ method: string; url: string; payload?: unknown }> = [
      { method: "GET", url: `/v1/communities/${COMMUNITY}/members` },
      {
        method: "POST",
        url: `/v1/communities/${COMMUNITY}/members`,
        payload: { walletAddress: TEST_OTHER_KEYPAIR.publicKey() }
      },
      { method: "GET", url: `/v1/communities/${COMMUNITY}/members/m-1` },
      {
        method: "PATCH",
        url: `/v1/communities/${COMMUNITY}/members/m-1/membership`,
        payload: { state: "suspended" }
      },
      { method: "GET", url: `/v1/communities/${COMMUNITY}/roles` },
      {
        method: "POST",
        url: `/v1/communities/${COMMUNITY}/roles`,
        payload: { name: "r", permissions: ["members:read"] }
      },
      { method: "GET", url: `/v1/communities/${COMMUNITY}/roles/r-1` },
      {
        method: "PATCH",
        url: `/v1/communities/${COMMUNITY}/roles/r-1`,
        payload: { name: "r2" }
      },
      { method: "DELETE", url: `/v1/communities/${COMMUNITY}/roles/r-1` },
      {
        method: "POST",
        url: `/v1/communities/${COMMUNITY}/members/m-1/roles`,
        payload: { roleId: "r-1" }
      },
      {
        method: "DELETE",
        url: `/v1/communities/${COMMUNITY}/members/m-1/roles/r-1`
      }
    ];
    for (const c of cases) {
      const res = await fx.app.inject({
        method: c.method as "GET",
        url: c.url,
        ...(c.payload !== undefined ? { payload: c.payload as object } : {})
      });
      assert.equal(res.statusCode, 401, `${c.method} ${c.url}`);
      assert.equal(res.json().error.code, "AUTHENTICATION_REQUIRED");
    }
    await fx.app.close();
  });
});

describe("Members endpoints", () => {
  it("onboards a wallet, lists and retrieves the member", async () => {
    const fx = makeApp();
    const { token, walletId } = await tokenFor(fx.app);
    grant(fx, walletId, ALL_PERMS);

    const onboard = await fx.app.inject({
      method: "POST",
      url: `/v1/communities/${COMMUNITY}/members`,
      headers: authHeaders(token),
      payload: { walletAddress: TEST_OTHER_KEYPAIR.publicKey() }
    });
    assert.equal(onboard.statusCode, 201);
    const member = onboard.json();
    assert.equal(member.communityId, COMMUNITY);
    assert.equal(member.membership.state, "active");
    assert.equal(member.wallet.address, TEST_OTHER_KEYPAIR.publicKey());
    assert.deepEqual(member.roles, []);

    const list = await fx.app.inject({
      method: "GET",
      url: `/v1/communities/${COMMUNITY}/members`,
      headers: authHeaders(token)
    });
    assert.equal(list.statusCode, 200);
    assert.equal(list.json().items.length, 1);
    assert.equal(list.json().items[0].id, member.id);

    const get = await fx.app.inject({
      method: "GET",
      url: `/v1/communities/${COMMUNITY}/members/${member.id}`,
      headers: authHeaders(token)
    });
    assert.equal(get.statusCode, 200);
    assert.equal(get.json().walletId, member.walletId);
    await fx.app.close();
  });

  it("returns 409 on duplicate onboarding and 400 on bad input", async () => {
    const fx = makeApp();
    const { token, walletId } = await tokenFor(fx.app);
    grant(fx, walletId, ALL_PERMS);
    const payload = { walletAddress: TEST_OTHER_KEYPAIR.publicKey() };
    const url = `/v1/communities/${COMMUNITY}/members`;

    assert.equal(
      (await fx.app.inject({ method: "POST", url, headers: authHeaders(token), payload })).statusCode,
      201
    );
    const dup = await fx.app.inject({
      method: "POST", url, headers: authHeaders(token), payload
    });
    assert.equal(dup.statusCode, 409);
    assert.equal(dup.json().error.code, "CONFLICT");

    for (const bad of [
      {},
      { walletAddress: "not-an-address" },
      { walletAddress: TEST_OTHER_KEYPAIR.publicKey(), walletId: "x" },
      { walletAddress: TEST_OTHER_KEYPAIR.publicKey(), role: "owner" },
      { walletAddress: TEST_OTHER_KEYPAIR.publicKey(), roleIds: "r-1" }
    ]) {
      const res = await fx.app.inject({
        method: "POST", url, headers: authHeaders(token), payload: bad
      });
      assert.equal(res.statusCode, 400, JSON.stringify(bad));
      assert.equal(res.json().error.code, "VALIDATION_FAILED");
    }
    await fx.app.close();
  });

  it("conceals member endpoints without the required permissions", async () => {
    const fx = makeApp();
    const { token, walletId } = await tokenFor(fx.app);
    // Read-only member: can list/get but cannot onboard or mutate.
    grant(fx, walletId, READ_ONLY);
    const url = `/v1/communities/${COMMUNITY}/members`;

    const list = await fx.app.inject({
      method: "GET", url, headers: authHeaders(token)
    });
    assert.equal(list.statusCode, 200);

    const onboard = await fx.app.inject({
      method: "POST", url, headers: authHeaders(token),
      payload: { walletAddress: TEST_OTHER_KEYPAIR.publicKey() }
    });
    assert.equal(onboard.statusCode, 404);
    assert.equal(onboard.json().error.code, "RESOURCE_NOT_FOUND");

    const patch = await fx.app.inject({
      method: "PATCH",
      url: `${url}/m-1/membership`,
      headers: authHeaders(token),
      payload: { state: "suspended" }
    });
    assert.equal(patch.statusCode, 404);

    // No permissions at all → even reads are concealed.
    const { token: t2, walletId: w2 } = await tokenFor(fx.app, TEST_OTHER_KEYPAIR);
    void w2;
    grant(fx, "nobody", []);
    const denied = await fx.app.inject({
      method: "GET", url, headers: authHeaders(t2)
    });
    assert.equal(denied.statusCode, 404);
    await fx.app.close();
  });

  it("applies membership transitions and rejects invalid ones", async () => {
    const fx = makeApp();
    const { token, walletId } = await tokenFor(fx.app);
    grant(fx, walletId, ALL_PERMS);
    await seedAdmin(fx);
    const onboard = await fx.app.inject({
      method: "POST",
      url: `/v1/communities/${COMMUNITY}/members`,
      headers: authHeaders(token),
      payload: { walletAddress: TEST_OTHER_KEYPAIR.publicKey() }
    });
    const memberId = onboard.json().id;
    const url = `/v1/communities/${COMMUNITY}/members/${memberId}/membership`;

    const suspend = await fx.app.inject({
      method: "PATCH", url, headers: authHeaders(token),
      payload: { state: "suspended" }
    });
    assert.equal(suspend.statusCode, 200);
    assert.equal(suspend.json().state, "suspended");

    // suspended → revoked is allowed; revoked → suspended is not.
    const revoke = await fx.app.inject({
      method: "PATCH", url, headers: authHeaders(token),
      payload: { state: "revoked" }
    });
    assert.equal(revoke.statusCode, 200);
    const bad = await fx.app.inject({
      method: "PATCH", url, headers: authHeaders(token),
      payload: { state: "suspended" }
    });
    assert.equal(bad.statusCode, 409);
    assert.equal(bad.json().error.code, "CONFLICT");

    // expiresAt set/clear.
    const expiry = await fx.app.inject({
      method: "PATCH", url, headers: authHeaders(token),
      payload: { expiresAt: "2030-01-01T00:00:00.000Z" }
    });
    assert.equal(expiry.statusCode, 200);
    assert.equal(expiry.json().expiresAt, "2030-01-01T00:00:00.000Z");
    const cleared = await fx.app.inject({
      method: "PATCH", url, headers: authHeaders(token),
      payload: { expiresAt: null }
    });
    assert.equal(cleared.statusCode, 200);
    assert.equal(cleared.json().expiresAt, null);

    for (const badBody of [
      {},
      { state: "banned" },
      { state: "active", memberId: "other" },
      { expiresAt: "not-a-date" }
    ]) {
      const res = await fx.app.inject({
        method: "PATCH", url, headers: authHeaders(token), payload: badBody
      });
      assert.equal(res.statusCode, 400, JSON.stringify(badBody));
    }
    await fx.app.close();
  });

  it("rejects removing the last effective administrator", async () => {
    const fx = makeApp();
    const { token, walletId } = await tokenFor(fx.app);
    grant(fx, walletId, ALL_PERMS);
    const { member: admin } = await seedAdmin(fx);

    const res = await fx.app.inject({
      method: "PATCH",
      url: `/v1/communities/${COMMUNITY}/members/${admin.id}/membership`,
      headers: authHeaders(token),
      payload: { state: "suspended" }
    });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error.code, "CONFLICT");
    await fx.app.close();
  });
});

describe("Roles endpoints", () => {
  it("creates, lists, gets, updates and deletes roles", async () => {
    const fx = makeApp();
    const { token, walletId } = await tokenFor(fx.app);
    grant(fx, walletId, ALL_PERMS);
    const base = `/v1/communities/${COMMUNITY}/roles`;

    const created = await fx.app.inject({
      method: "POST", url: base, headers: authHeaders(token),
      payload: {
        name: "moderator",
        description: "Moderates",
        permissions: ["members:read", "members:manage"]
      }
    });
    assert.equal(created.statusCode, 201);
    const role = created.json();
    assert.equal(role.name, "moderator");
    assert.deepEqual(role.permissions, ["members:read", "members:manage"]);

    const list = await fx.app.inject({
      method: "GET", url: base, headers: authHeaders(token)
    });
    assert.equal(list.statusCode, 200);
    assert.equal(list.json().items.length, 1);

    const got = await fx.app.inject({
      method: "GET", url: `${base}/${role.id}`, headers: authHeaders(token)
    });
    assert.equal(got.statusCode, 200);
    assert.equal(got.json().id, role.id);

    const updated = await fx.app.inject({
      method: "PATCH", url: `${base}/${role.id}`, headers: authHeaders(token),
      payload: { description: "Updated" }
    });
    assert.equal(updated.statusCode, 200);
    assert.equal(updated.json().description, "Updated");

    const deleted = await fx.app.inject({
      method: "DELETE", url: `${base}/${role.id}`, headers: authHeaders(token)
    });
    assert.equal(deleted.statusCode, 204);
    const gone = await fx.app.inject({
      method: "GET", url: `${base}/${role.id}`, headers: authHeaders(token)
    });
    assert.equal(gone.statusCode, 404);
    await fx.app.close();
  });

  it("validates role bodies and enforces the no-escalation rule", async () => {
    const fx = makeApp();
    const { token, walletId } = await tokenFor(fx.app);
    // roles:manage without passes:manage cannot mint pass permissions.
    grant(fx, walletId, [
      "community:read", "members:read", "members:manage",
      "roles:read", "roles:manage"
    ]);
    const base = `/v1/communities/${COMMUNITY}/roles`;

    for (const bad of [
      {},
      { name: "Bad Name", permissions: ["members:read"] },
      { name: "ok", permissions: [] },
      { name: "ok", permissions: ["bogus:perm"] },
      { name: "ok", permissions: ["members:read", "members:read"] },
      { name: "ok", permissions: ["members:read"], extra: 1 }
    ]) {
      const res = await fx.app.inject({
        method: "POST", url: base, headers: authHeaders(token), payload: bad
      });
      assert.equal(res.statusCode, 400, JSON.stringify(bad));
    }

    const escalation = await fx.app.inject({
      method: "POST", url: base, headers: authHeaders(token),
      payload: { name: "escalator", permissions: ["passes:manage"] }
    });
    assert.equal(escalation.statusCode, 403);
    assert.equal(escalation.json().error.code, "PERMISSION_DENIED");
    await fx.app.close();
  });

  it("conceals role endpoints without roles permissions", async () => {
    const fx = makeApp();
    const { token, walletId } = await tokenFor(fx.app);
    grant(fx, walletId, READ_ONLY);
    const base = `/v1/communities/${COMMUNITY}/roles`;

    const list = await fx.app.inject({
      method: "GET", url: base, headers: authHeaders(token)
    });
    assert.equal(list.statusCode, 200);

    const create = await fx.app.inject({
      method: "POST", url: base, headers: authHeaders(token),
      payload: { name: "nope", permissions: ["members:read"] }
    });
    assert.equal(create.statusCode, 404);
    await fx.app.close();
  });
});

describe("Role assignment endpoints", () => {
  it("assigns and removes roles with permission checks", async () => {
    const fx = makeApp();
    const { token, walletId } = await tokenFor(fx.app);
    grant(fx, walletId, ALL_PERMS);
    await seedAdmin(fx);

    // Create a limited role and a target member.
    const roleRes = await fx.app.inject({
      method: "POST",
      url: `/v1/communities/${COMMUNITY}/roles`,
      headers: authHeaders(token),
      payload: { name: "helper", permissions: ["activity:read"] }
    });
    const roleId = roleRes.json().id;
    const memberRes = await fx.app.inject({
      method: "POST",
      url: `/v1/communities/${COMMUNITY}/members`,
      headers: authHeaders(token),
      payload: { walletAddress: TEST_OTHER_KEYPAIR.publicKey() }
    });
    const memberId = memberRes.json().id;

    const assign = await fx.app.inject({
      method: "POST",
      url: `/v1/communities/${COMMUNITY}/members/${memberId}/roles`,
      headers: authHeaders(token),
      payload: { roleId }
    });
    assert.equal(assign.statusCode, 201);
    assert.equal(assign.json().roleDefinitionId, roleId);
    assert.equal(assign.json().memberId, memberId);

    // Duplicate assignment → 409.
    const dup = await fx.app.inject({
      method: "POST",
      url: `/v1/communities/${COMMUNITY}/members/${memberId}/roles`,
      headers: authHeaders(token),
      payload: { roleId }
    });
    assert.equal(dup.statusCode, 409);

    const member = await fx.app.inject({
      method: "GET",
      url: `/v1/communities/${COMMUNITY}/members/${memberId}`,
      headers: authHeaders(token)
    });
    assert.deepEqual(member.json().roles.map((r: { name: string }) => r.name), ["helper"]);

    const unassign = await fx.app.inject({
      method: "DELETE",
      url: `/v1/communities/${COMMUNITY}/members/${memberId}/roles/${roleId}`,
      headers: authHeaders(token)
    });
    assert.equal(unassign.statusCode, 204);

    const again = await fx.app.inject({
      method: "DELETE",
      url: `/v1/communities/${COMMUNITY}/members/${memberId}/roles/${roleId}`,
      headers: authHeaders(token)
    });
    assert.equal(again.statusCode, 404);
    await fx.app.close();
  });

  it("conceals cross-community and missing resources", async () => {
    const fx = makeApp();
    const { token, walletId } = await tokenFor(fx.app);
    grant(fx, walletId, ALL_PERMS);

    // Unknown community → 404 everywhere.
    for (const [method, url, payload] of [
      ["GET", `/v1/communities/ghost/members`, undefined],
      ["GET", `/v1/communities/ghost/roles`, undefined],
      ["POST", `/v1/communities/ghost/members`, { walletAddress: TEST_OTHER_KEYPAIR.publicKey() }],
      ["POST", `/v1/communities/ghost/roles`, { name: "x", permissions: ["members:read"] }]
    ] as const) {
      const res = await fx.app.inject({
        method, url, headers: authHeaders(token),
        ...(payload ? { payload } : {})
      });
      assert.equal(res.statusCode, 404, `${method} ${url}`);
      assert.equal(res.json().error.code, "RESOURCE_NOT_FOUND");
    }
    await fx.app.close();
  });
});

describe("Community admin API — pagination and errors", () => {
  it("paginates members deterministically", async () => {
    const fx = makeApp();
    const { token, walletId } = await tokenFor(fx.app);
    grant(fx, walletId, ALL_PERMS);
    for (let i = 0; i < 3; i++) {
      await fx.members.createWithMembership({
        communityId: COMMUNITY,
        walletId: `w-page-${i}`
      });
    }
    const url = `/v1/communities/${COMMUNITY}/members`;
    const p1 = await fx.app.inject({
      method: "GET", url: `${url}?limit=2`, headers: authHeaders(token)
    });
    assert.equal(p1.statusCode, 200);
    assert.equal(p1.json().items.length, 2);
    assert.ok(p1.json().nextCursor);
    const p2 = await fx.app.inject({
      method: "GET",
      url: `${url}?limit=2&cursor=${encodeURIComponent(p1.json().nextCursor)}`,
      headers: authHeaders(token)
    });
    assert.equal(p2.statusCode, 200);
    const ids = [...p1.json().items, ...p2.json().items].map((m: { id: string }) => m.id);
    assert.equal(new Set(ids).size, 3);

    for (const bad of ["?limit=0", "?limit=101", "?limit=x", "?bogus=1"]) {
      const res = await fx.app.inject({
        method: "GET", url: `${url}${bad}`, headers: authHeaders(token)
      });
      assert.equal(res.statusCode, 400, bad);
    }
    await fx.app.close();
  });

  it("returns the standard error envelope with correlation id", async () => {
    const fx = makeApp();
    const { token, walletId } = await tokenFor(fx.app);
    grant(fx, walletId, ALL_PERMS);
    const res = await fx.app.inject({
      method: "GET",
      url: `/v1/communities/${COMMUNITY}/members/missing`,
      headers: { ...authHeaders(token), "x-correlation-id": "admin-corr-1" }
    });
    assert.equal(res.statusCode, 404);
    const body = res.json();
    assert.equal(body.error.code, "RESOURCE_NOT_FOUND");
    assert.equal(body.error.correlationId, "admin-corr-1");
    await fx.app.close();
  });
});
