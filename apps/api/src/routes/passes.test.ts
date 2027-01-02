import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import type { Keypair } from "@stellar/stellar-sdk";
import { buildApp } from "../app.js";
import type { DatabaseClient } from "../infrastructure/database/client.js";
import { MemberService } from "../modules/administration/member.service.js";
import { RoleService } from "../modules/administration/role.service.js";
import { PassDefinitionService } from "../modules/passes/pass-definition.service.js";
import { PassService } from "../modules/passes/pass.service.js";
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
  InlinePassUnitOfWork,
  InMemoryPassDefinitionRepository,
  InMemoryPassRepository,
  activeMemberContext
} from "../testing/memory-repositories.js";
import { COMMUNITY_PERMISSIONS } from "../modules/authorisation/permissions.js";
import type { CommunityAccessContext } from "../modules/authorisation/authorisation.repository.js";

const healthyDatabase: DatabaseClient = {
  $queryRaw: async () => [{ "?column?": 1 }]
};

const COMMUNITY = "comm-1";
const ALL_PERMS = [...COMMUNITY_PERMISSIONS];
const PASSES_MANAGE = ["passes:manage"];
const PASSES_READ = ["passes:read"];

interface Fixture {
  app: FastifyInstance;
  authzRepo: FakeAuthorisationRepository;
  members: InMemoryMemberRepository;
  passDefinitions: InMemoryPassDefinitionRepository;
  passes: InMemoryPassRepository;
}

function memberContext(
  memberId: string,
  permissions: string[]
): CommunityAccessContext {
  return {
    communityExists: true,
    member: {
      memberId,
      permissions,
      membership: { state: "active", expiresAt: null }
    }
  };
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
  const passDefinitions = new InMemoryPassDefinitionRepository();
  const passes = new InMemoryPassRepository();
  passes.linkMembers(members);
  const communityRepo = new InMemoryCommunityRepository();
  const authorisation = new AuthorisationService(authzRepo);
  const adminUow = new InlineAdministrationUnitOfWork(
    authzRepo,
    members,
    roles,
    walletRepo
  );
  const passUow = new InlinePassUnitOfWork(
    authzRepo,
    members,
    passDefinitions,
    passes
  );

  const services: AppServices = {
    community: new CommunityService(communityRepo),
    wallets,
    authentication,
    sessions,
    authorisation,
    members: new MemberService(members, adminUow, authorisation),
    roles: new RoleService(roles, members, adminUow, authorisation),
    passDefinitions: new PassDefinitionService(
      passDefinitions,
      passUow,
      authorisation
    ),
    passes: new PassService(passes, passUow, authorisation)
  };

  const app = buildApp({ database: healthyDatabase, services });
  return { app, authzRepo, members, passDefinitions, passes };
}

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

/** Grants the wallet a member context with the given permissions. */
function grant(
  fx: Fixture,
  walletId: string,
  permissions: string[],
  memberId = `member-${walletId}`,
  communityId = COMMUNITY
) {
  fx.authzRepo.set(
    communityId,
    walletId,
    memberContext(memberId, permissions)
  );
}

/**
 * Seeds a real member record + matching authz context, returning its id.
 */
async function seedMember(
  fx: Fixture,
  walletId: string,
  permissions: string[] = []
) {
  const member = await fx.members.createWithMembership({
    communityId: COMMUNITY,
    walletId
  });
  grant(fx, walletId, permissions, member.id);
  return member;
}

const DEF = `/v1/communities/${COMMUNITY}/pass-definitions`;
const PASS = `/v1/communities/${COMMUNITY}/passes`;

describe("Pass HTTP API — authentication", () => {
  it("requires bearer auth on every pass endpoint", async () => {
    const fx = makeApp();
    const endpoints = [
      ["POST", DEF, { name: "X" }],
      ["GET", DEF, undefined],
      ["GET", `${DEF}/d1`, undefined],
      ["PATCH", `${DEF}/d1`, { state: "inactive" }],
      ["POST", PASS, { passDefinitionId: "d", memberId: "m" }],
      ["GET", PASS, undefined],
      ["GET", `${PASS}/p1`, undefined],
      ["PATCH", `${PASS}/p1/state`, { state: "revoked" }],
      ["GET", "/v1/me/passes", undefined]
    ] as const;
    for (const [method, url, payload] of endpoints) {
      const res = await fx.app.inject({
        method,
        url,
        ...(payload ? { payload } : {})
      });
      assert.equal(res.statusCode, 401, `${method} ${url}`);
      assert.equal(res.json().error.code, "AUTHENTICATION_REQUIRED");
    }
    await fx.app.close();
  });
});

describe("Pass definitions endpoints", () => {
  it("creates, lists, gets, updates and paginates definitions", async () => {
    const fx = makeApp();
    const { token, walletId } = await tokenFor(fx.app);
    grant(fx, walletId, ALL_PERMS);
    await seedMember(fx, walletId, ALL_PERMS);

    const created = await fx.app.inject({
      method: "POST",
      url: DEF,
      headers: authHeaders(token),
      payload: {
        name: "Premium Member",
        description: "Premium credential",
        defaultValiditySeconds: 2592000
      }
    });
    assert.equal(created.statusCode, 201, created.body);
    const def = created.json();
    assert.equal(def.name, "Premium Member");
    assert.equal(def.state, "active");
    assert.equal(def.defaultValiditySeconds, 2592000);

    const got = await fx.app.inject({
      method: "GET",
      url: `${DEF}/${def.id}`,
      headers: authHeaders(token)
    });
    assert.equal(got.statusCode, 200);
    assert.equal(got.json().id, def.id);

    const patched = await fx.app.inject({
      method: "PATCH",
      url: `${DEF}/${def.id}`,
      headers: authHeaders(token),
      payload: { state: "inactive", name: "Premium Plus" }
    });
    assert.equal(patched.statusCode, 200, patched.body);
    assert.equal(patched.json().state, "inactive");
    assert.equal(patched.json().name, "Premium Plus");

    const list = await fx.app.inject({
      method: "GET",
      url: DEF,
      headers: authHeaders(token)
    });
    assert.equal(list.statusCode, 200);
    assert.equal(list.json().items.length, 1);

    await fx.app.close();
  });

  it("rejects invalid bodies, unknown fields and duplicates", async () => {
    const fx = makeApp();
    const { token, walletId } = await tokenFor(fx.app);
    grant(fx, walletId, ALL_PERMS);
    await seedMember(fx, walletId, ALL_PERMS);

    for (const payload of [
      {},
      { name: "" },
      { name: "x".repeat(121) },
      { name: "Ok", defaultValiditySeconds: 30 },
      { name: "Ok", permissions: ["passes:manage"] },
      { name: "Ok", state: "revoked" }
    ]) {
      const res = await fx.app.inject({
        method: "POST",
        url: DEF,
        headers: authHeaders(token),
        payload
      });
      assert.equal(res.statusCode, 400, JSON.stringify(payload));
      assert.equal(res.json().error.code, "VALIDATION_FAILED");
    }

    await fx.app.inject({
      method: "POST",
      url: DEF,
      headers: authHeaders(token),
      payload: { name: "Dup" }
    });
    const dup = await fx.app.inject({
      method: "POST",
      url: DEF,
      headers: authHeaders(token),
      payload: { name: "Dup" }
    });
    assert.equal(dup.statusCode, 409);
    assert.equal(dup.json().error.code, "CONFLICT");
    await fx.app.close();
  });

  it("conceals definition endpoints without passes permissions", async () => {
    const fx = makeApp();
    const { token, walletId } = await tokenFor(fx.app);
    grant(fx, walletId, ["community:read"]);
    await seedMember(fx, walletId, ["community:read"]);

    for (const [method, url, payload] of [
      ["GET", DEF, undefined],
      ["POST", DEF, { name: "X" }],
      ["GET", `${DEF}/missing`, undefined],
      ["PATCH", `${DEF}/missing`, { state: "inactive" }]
    ] as const) {
      const res = await fx.app.inject({
        method,
        url,
        headers: authHeaders(token),
        payload
      });
      assert.equal(res.statusCode, 404, `${method} ${url}`);
      assert.equal(res.json().error.code, "RESOURCE_NOT_FOUND");
    }
    await fx.app.close();
  });
});

describe("Issued pass endpoints", () => {
  async function seed(fx: Fixture) {
    const admin = await tokenFor(fx.app);
    grant(fx, admin.walletId, ALL_PERMS);
    const adminMember = await seedMember(fx, admin.walletId, ALL_PERMS);
    const holderAuth = await tokenFor(fx.app, TEST_OTHER_KEYPAIR);
    const holder = await seedMember(fx, holderAuth.walletId, []);
    const def = await fx.passDefinitions.create({
      communityId: COMMUNITY,
      name: "Premium",
      description: null,
      defaultValiditySeconds: null
    });
    return { admin, holderAuth, adminMember, holder, def };
  }

  it("issues, inspects, filters and manages pass lifecycle", async () => {
    const fx = makeApp();
    const { admin, holderAuth, adminMember, holder, def } = await seed(fx);

    const issued = await fx.app.inject({
      method: "POST",
      url: PASS,
      headers: authHeaders(admin.token),
      payload: {
        passDefinitionId: def.id,
        memberId: holder.id,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString()
      }
    });
    assert.equal(issued.statusCode, 201, issued.body);
    const pass = issued.json();
    assert.equal(pass.memberId, holder.id);
    assert.equal(pass.issuedByMemberId, adminMember.id);
    assert.equal(pass.state, "active");
    assert.equal(pass.validity.valid, true);
    assert.equal(pass.validity.reason, null);

    const got = await fx.app.inject({
      method: "GET",
      url: `${PASS}/${pass.id}`,
      headers: authHeaders(admin.token)
    });
    assert.equal(got.statusCode, 200);
    assert.equal(got.json().id, pass.id);

    const filtered = await fx.app.inject({
      method: "GET",
      url: `${PASS}?memberId=${holder.id}&state=active`,
      headers: authHeaders(admin.token)
    });
    assert.equal(filtered.statusCode, 200);
    assert.equal(filtered.json().items.length, 1);

    const suspended = await fx.app.inject({
      method: "PATCH",
      url: `${PASS}/${pass.id}/state`,
      headers: authHeaders(admin.token),
      payload: { state: "suspended" }
    });
    assert.equal(suspended.statusCode, 200, suspended.body);
    assert.equal(suspended.json().validity.reason, "SUSPENDED");

    const listed = await fx.app.inject({
      method: "GET",
      url: `${PASS}?state=suspended`,
      headers: authHeaders(admin.token)
    });
    assert.equal(listed.json().items[0].id, pass.id);

    const revoked = await fx.app.inject({
      method: "PATCH",
      url: `${PASS}/${pass.id}/state`,
      headers: authHeaders(admin.token),
      payload: { state: "revoked" }
    });
    assert.equal(revoked.statusCode, 200);
    assert.equal(revoked.json().state, "revoked");
    assert.ok(revoked.json().revokedAt);

    // Terminal: cannot resurrect.
    const resurrect = await fx.app.inject({
      method: "PATCH",
      url: `${PASS}/${pass.id}/state`,
      headers: authHeaders(admin.token),
      payload: { state: "active" }
    });
    assert.equal(resurrect.statusCode, 409);
    await fx.app.close();
    void holderAuth;
  });

  it("rejects duplicate issuance, inactive definitions and bad intervals", async () => {
    const fx = makeApp();
    const { admin, holder, def } = await seed(fx);

    const first = await fx.app.inject({
      method: "POST",
      url: PASS,
      headers: authHeaders(admin.token),
      payload: { passDefinitionId: def.id, memberId: holder.id }
    });
    assert.equal(first.statusCode, 201, first.body);

    const dup = await fx.app.inject({
      method: "POST",
      url: PASS,
      headers: authHeaders(admin.token),
      payload: { passDefinitionId: def.id, memberId: holder.id }
    });
    assert.equal(dup.statusCode, 409);
    assert.equal(dup.json().error.code, "CONFLICT");

    const badInterval = await fx.app.inject({
      method: "POST",
      url: PASS,
      headers: authHeaders(admin.token),
      payload: {
        passDefinitionId: def.id,
        memberId: holder.id,
        expiresAt: "2020-01-01T00:00:00.000Z"
      }
    });
    // Interval validation runs inside the transaction before the
    // duplicate check result matters — an already-expired instant is
    // a 400 regardless of duplicate state.
    assert.equal(badInterval.statusCode, 400);
    assert.equal(badInterval.json().error.code, "VALIDATION_FAILED");

    const other = await seedMember(fx, "w-third", []);
    const invalid = await fx.app.inject({
      method: "POST",
      url: PASS,
      headers: authHeaders(admin.token),
      payload: {
        passDefinitionId: def.id,
        memberId: other.id,
        validFrom: "2027-06-01T00:00:00.000Z",
        expiresAt: "2027-01-01T00:00:00.000Z"
      }
    });
    assert.equal(invalid.statusCode, 400);
    assert.equal(invalid.json().error.code, "VALIDATION_FAILED");

    // Inactive definition cannot issue.
    const def2 = await fx.passDefinitions.create({
      communityId: COMMUNITY,
      name: "Off",
      description: null,
      defaultValiditySeconds: null
    });
    await fx.passDefinitions.update(COMMUNITY, def2.id, {
      state: "inactive"
    });
    const other2 = await seedMember(fx, "w-fourth", []);
    const inactive = await fx.app.inject({
      method: "POST",
      url: PASS,
      headers: authHeaders(admin.token),
      payload: { passDefinitionId: def2.id, memberId: other2.id }
    });
    assert.equal(inactive.statusCode, 409);
    assert.equal(inactive.json().error.code, "CONFLICT");
    await fx.app.close();
  });

  it("serves holder self-service /v1/me/passes", async () => {
    const fx = makeApp();
    const { admin, holder, holderAuth, def } = await seed(fx);

    const issued = await fx.app.inject({
      method: "POST",
      url: PASS,
      headers: authHeaders(admin.token),
      payload: { passDefinitionId: def.id, memberId: holder.id }
    });
    assert.equal(issued.statusCode, 201, issued.body);
    const passId = issued.json().id;

    // Holder sees their own pass without any community permission.
    const mine = await fx.app.inject({
      method: "GET",
      url: "/v1/me/passes",
      headers: authHeaders(holderAuth.token)
    });
    assert.equal(mine.statusCode, 200, mine.body);
    assert.equal(mine.json().items.length, 1);
    assert.equal(mine.json().items[0].id, passId);
    assert.equal(mine.json().items[0].communityId, COMMUNITY);

    // Admin wallet (no passes held) sees an empty page.
    const adminMine = await fx.app.inject({
      method: "GET",
      url: "/v1/me/passes",
      headers: authHeaders(admin.token)
    });
    assert.equal(adminMine.statusCode, 200);
    assert.equal(adminMine.json().items.length, 0);

    // Unauthenticated rejected.
    const anon = await fx.app.inject({ method: "GET", url: "/v1/me/passes" });
    assert.equal(anon.statusCode, 401);
    await fx.app.close();
  });

  it("rejects malformed requests and conceals foreign resources", async () => {
    const fx = makeApp();
    const { admin, holder, def } = await seed(fx);

    for (const payload of [
      {},
      { passDefinitionId: def.id },
      { memberId: holder.id },
      { passDefinitionId: def.id, memberId: holder.id, issuer: "x" },
      { passDefinitionId: 1, memberId: holder.id }
    ]) {
      const res = await fx.app.inject({
        method: "POST",
        url: PASS,
        headers: authHeaders(admin.token),
        payload
      });
      assert.equal(res.statusCode, 400, JSON.stringify(payload));
    }

    const foreign = await fx.app.inject({
      method: "GET",
      url: `/v1/communities/comm-other/passes/${def.id}`,
      headers: authHeaders(admin.token)
    });
    assert.equal(foreign.statusCode, 404);

    const badState = await fx.app.inject({
      method: "PATCH",
      url: `${PASS}/missing/state`,
      headers: authHeaders(admin.token),
      payload: { state: "expired" }
    });
    assert.equal(badState.statusCode, 400);

    const missingState = await fx.app.inject({
      method: "PATCH",
      url: `${PASS}/missing/state`,
      headers: authHeaders(admin.token),
      payload: {}
    });
    assert.equal(missingState.statusCode, 400);
    await fx.app.close();
  });
});
