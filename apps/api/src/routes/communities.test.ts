import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import type { Keypair } from "@stellar/stellar-sdk";
import { RateLimiter } from "@guildpass/rate-limit";
import { buildApp } from "../app.js";
import type { DatabaseClient } from "../infrastructure/database/client.js";
import { CommunityService } from "../modules/communities/community.service.js";
import { CommunityCreationService } from "../modules/communities/community-creation.service.js";
import { CommunityAccessService } from "../modules/communities/community-access.service.js";
import { AuthorisationService } from "../modules/authorisation/authorisation.service.js";
import { AuthenticationService } from "../modules/auth/authentication.service.js";
import { SessionService } from "../modules/auth/session.service.js";
import { WalletService } from "../modules/wallets/wallet.service.js";
import { AppError } from "../errors/app-error.js";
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
  FakeCommunityBootstrapRepository,
  FakeAccessibleCommunityRepository,
  FakeAuthorisationRepository,
  InlineUnitOfWork,
  activeMemberContext
} from "../testing/memory-repositories.js";

const healthyDatabase: DatabaseClient = {
  $queryRaw: async () => [{ "?column?": 1 }]
};

interface Fixture {
  app: FastifyInstance;
  authzRepo: FakeAuthorisationRepository;
  communityRepo: InMemoryCommunityRepository;
  bootstrapRepo: FakeCommunityBootstrapRepository;
  accessibleRepo: FakeAccessibleCommunityRepository;
  walletRepo: MemoryWalletRepository;
}

function makeApp(options: {
  createLimiter?: RateLimiter;
} = {}): Fixture {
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
  const communityRepo = new InMemoryCommunityRepository();
  const bootstrapRepo = new FakeCommunityBootstrapRepository();
  const accessibleRepo = new FakeAccessibleCommunityRepository();
  const authorisation = new AuthorisationService(authzRepo);
  const communityService = new CommunityService(communityRepo);

  const app = buildApp({
    database: healthyDatabase,
    services: {
      community: communityService,
      wallets,
      authentication,
      sessions,
      authorisation,
      communityCreation: new CommunityCreationService(bootstrapRepo),
      communityAccess: new CommunityAccessService(
        authorisation,
        communityService,
        accessibleRepo,
        new InlineUnitOfWork(authzRepo, communityRepo)
      )
    },
    communityCreateLimiter: options.createLimiter
  });

  return {
    app,
    authzRepo,
    communityRepo,
    bootstrapRepo,
    accessibleRepo,
    walletRepo
  };
}

/** Runs the real SEP-10 challenge flow and returns a bearer token. */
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

describe("Community HTTP API — authentication", () => {
  it("requires bearer auth on every community endpoint", async () => {
    const { app } = makeApp();
    const cases: Array<{
      method: "GET" | "POST" | "PATCH";
      url: string;
      payload?: string | Record<string, unknown>;
    }> = [
      { method: "POST", url: "/v1/communities", payload: { name: "N", slug: "n-slug" } },
      { method: "GET", url: "/v1/communities" },
      { method: "GET", url: "/v1/communities/c-1" },
      { method: "PATCH", url: "/v1/communities/c-1", payload: { name: "N" } }
    ];
    for (const c of cases) {
      const res = await app.inject({
        method: c.method,
        url: c.url,
        ...(c.payload !== undefined ? { payload: c.payload } : {})
      });
      assert.equal(res.statusCode, 401, `${c.method} ${c.url}`);
      assert.equal(res.json().error.code, "AUTHENTICATION_REQUIRED");
    }
    await app.close();
  });

  it("rejects malformed and invalid tokens", async () => {
    const { app } = makeApp();
    for (const authorization of [
      "Bearer garbage",
      "Token abc",
      "Bearer "
    ]) {
      const res = await app.inject({
        method: "GET",
        url: "/v1/communities",
        headers: { authorization }
      });
      assert.equal(res.statusCode, 401);
    }
    await app.close();
  });
});

describe("POST /v1/communities", () => {
  it("creates a community with 201, Location header and canonical shape", async () => {
    const { app, bootstrapRepo } = makeApp();
    const { token, walletId } = await tokenFor(app);

    const res = await app.inject({
      method: "POST",
      url: "/v1/communities",
      headers: authHeaders(token),
      payload: { name: "Example Guild", slug: "example-guild" }
    });

    assert.equal(res.statusCode, 201);
    assert.equal(res.headers.location, "/v1/communities/community-1");
    const body = res.json();
    assert.deepEqual(Object.keys(body).sort(), [
      "createdAt",
      "id",
      "name",
      "slug",
      "updatedAt"
    ]);
    assert.equal(body.name, "Example Guild");
    assert.equal(body.slug, "example-guild");
    assert.match(body.createdAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    // Bootstrap received the principal's wallet — never request data.
    assert.equal(bootstrapRepo.calls.length, 1);
    assert.equal(bootstrapRepo.calls[0].walletId, walletId);
    await app.close();
  });

  it("rejects invalid bodies and smuggled owner fields", async () => {
    const { app } = makeApp();
    const { token } = await tokenFor(app);

    const cases: Array<Record<string, unknown> | unknown[]> = [
      {},
      { name: "Only Name" },
      { slug: "only-slug" },
      { name: "N", slug: "Bad Slug" },
      { name: 123, slug: "num-name" },
      { name: "N", slug: "ok-slug", walletId: "attacker-wallet" },
      { name: "N", slug: "ok-slug", ownerAddress: "GOTHER" },
      { name: "N", slug: "ok-slug", roleDefinitionId: "r-x" },
      { name: "N", slug: "ok-slug", permissions: ["community:read"] },
      [1, 2, 3]
    ];
    for (const payload of cases) {
      const res = await app.inject({
        method: "POST",
        url: "/v1/communities",
        headers: authHeaders(token),
        payload
      });
      assert.equal(res.statusCode, 400, JSON.stringify(payload));
      assert.equal(res.json().error.code, "VALIDATION_FAILED");
    }
    await app.close();
  });

  it("maps duplicate slugs to 409 CONFLICT", async () => {
    const { app, bootstrapRepo } = makeApp();
    bootstrapRepo.failWith = new AppError(
      "CONFLICT",
      "A community with this slug already exists."
    );
    const { token } = await tokenFor(app);

    const res = await app.inject({
      method: "POST",
      url: "/v1/communities",
      headers: authHeaders(token),
      payload: { name: "Dup", slug: "dup-slug" }
    });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error.code, "CONFLICT");
    await app.close();
  });

  it("rate-limits community creation per client", async () => {
    const { app } = makeApp({
      createLimiter: new RateLimiter({ limit: 2, windowMs: 60_000 })
    });
    const { token } = await tokenFor(app);
    const payload = { name: "RL", slug: "rl-slug" };

    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: "/v1/communities",
          headers: authHeaders(token),
          payload
        })
      ).statusCode,
      201
    );
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: "/v1/communities",
          headers: authHeaders(token),
          payload: { name: "RL2", slug: "rl-slug-2" }
        })
      ).statusCode,
      201
    );
    const third = await app.inject({
      method: "POST",
      url: "/v1/communities",
      headers: authHeaders(token),
      payload: { name: "RL3", slug: "rl-slug-3" }
    });
    assert.equal(third.statusCode, 429);
    assert.equal(third.json().error.code, "RATE_LIMITED");
    await app.close();
  });
});

describe("GET /v1/communities", () => {
  it("returns an empty page for a wallet with no accessible communities", async () => {
    const { app, accessibleRepo } = makeApp();
    const { token, walletId } = await tokenFor(app);

    const res = await app.inject({
      method: "GET",
      url: "/v1/communities",
      headers: authHeaders(token)
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { items: [], nextCursor: null });

    // Scoping parameters are bound to the principal — never the request.
    assert.equal(accessibleRepo.calls.length, 1);
    assert.equal(accessibleRepo.calls[0].walletId, walletId);
    assert.equal(accessibleRepo.calls[0].permission, "community:read");
    await app.close();
  });

  it("returns serialised authorised items and nextCursor", async () => {
    const { app, accessibleRepo } = makeApp();
    const { token } = await tokenFor(app);
    const now = new Date("2026-01-01T00:00:00.000Z");
    accessibleRepo.page = {
      items: [
        {
          id: "c-9",
          name: "Nine",
          slug: "nine",
          createdAt: now,
          updatedAt: now
        }
      ],
      nextCursor: "opaque-cursor"
    };

    const res = await app.inject({
      method: "GET",
      url: "/v1/communities?limit=5",
      headers: authHeaders(token)
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.items.length, 1);
    assert.equal(body.items[0].id, "c-9");
    assert.equal(body.items[0].createdAt, "2026-01-01T00:00:00.000Z");
    assert.equal(body.nextCursor, "opaque-cursor");
    assert.equal(accessibleRepo.calls[0].limit, 5);
    await app.close();
  });

  it("rejects invalid pagination parameters", async () => {
    const { app } = makeApp();
    const { token } = await tokenFor(app);
    for (const url of [
      "/v1/communities?limit=0",
      "/v1/communities?limit=101",
      "/v1/communities?limit=abc",
      "/v1/communities?cursor=!!!bad",
      "/v1/communities?bogus=1"
    ]) {
      const res = await app.inject({
        method: "GET",
        url,
        headers: authHeaders(token)
      });
      assert.equal(res.statusCode, 400, url);
      assert.equal(res.json().error.code, "VALIDATION_FAILED");
    }
    await app.close();
  });
});

describe("GET /v1/communities/:communityId", () => {
  it("returns the community for an authorised reader", async () => {
    const { app, authzRepo, communityRepo } = makeApp();
    const { token, walletId } = await tokenFor(app);
    const created = await communityRepo.create({
      name: "Visible",
      slug: "visible"
    });
    authzRepo.set(created.id, walletId, activeMemberContext(["community:read"]));

    const res = await app.inject({
      method: "GET",
      url: `/v1/communities/${created.id}`,
      headers: authHeaders(token)
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().slug, "visible");
    await app.close();
  });

  it("conceals inaccessible and nonexistent communities as 404", async () => {
    const { app, authzRepo, communityRepo } = makeApp();
    const { token, walletId } = await tokenFor(app);
    const secret = await communityRepo.create({
      name: "Secret",
      slug: "secret"
    });
    // Member exists but holds no community:read.
    authzRepo.set(secret.id, walletId, activeMemberContext(["members:read"]));

    for (const id of [secret.id, "does-not-exist"]) {
      const res = await app.inject({
        method: "GET",
        url: `/v1/communities/${id}`,
        headers: authHeaders(token)
      });
      assert.equal(res.statusCode, 404, id);
      assert.equal(res.json().error.code, "RESOURCE_NOT_FOUND");
    }
    await app.close();
  });
});

describe("PATCH /v1/communities/:communityId", () => {
  it("updates metadata for an authorised caller", async () => {
    const { app, authzRepo, communityRepo } = makeApp();
    const { token, walletId } = await tokenFor(app);
    const created = await communityRepo.create({
      name: "Before",
      slug: "before"
    });
    authzRepo.set(
      created.id,
      walletId,
      activeMemberContext(["community:update"])
    );

    const res = await app.inject({
      method: "PATCH",
      url: `/v1/communities/${created.id}`,
      headers: authHeaders(token),
      payload: { name: "After", slug: "after" }
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().name, "After");
    assert.equal(res.json().slug, "after");
    await app.close();
  });

  it("conceals updates without community:update and rejects bad bodies", async () => {
    const { app, authzRepo, communityRepo } = makeApp();
    const { token, walletId } = await tokenFor(app);
    const created = await communityRepo.create({
      name: "Locked",
      slug: "locked"
    });
    authzRepo.set(created.id, walletId, activeMemberContext(["community:read"]));

    const denied = await app.inject({
      method: "PATCH",
      url: `/v1/communities/${created.id}`,
      headers: authHeaders(token),
      payload: { name: "Hijack" }
    });
    assert.equal(denied.statusCode, 404);
    assert.equal(communityRepo.rows.get(created.id)?.name, "Locked");

    // Grant update, then probe invalid bodies.
    authzRepo.set(
      created.id,
      walletId,
      activeMemberContext(["community:update"])
    );
    for (const payload of [
      {},
      { id: "hacked" },
      { createdAt: "2020-01-01" },
      { ownerWalletId: "w-2" },
      { name: "" },
      { slug: "Bad Slug" }
    ]) {
      const res = await app.inject({
        method: "PATCH",
        url: `/v1/communities/${created.id}`,
        headers: authHeaders(token),
        payload
      });
      assert.equal(res.statusCode, 400, JSON.stringify(payload));
    }
    await app.close();
  });

  it("returns 409 on slug conflicts", async () => {
    const { app, authzRepo, communityRepo } = makeApp();
    const { token, walletId } = await tokenFor(app);
    const a = await communityRepo.create({ name: "A", slug: "slug-a" });
    await communityRepo.create({ name: "B", slug: "slug-b" });
    authzRepo.set(a.id, walletId, activeMemberContext(["community:update"]));

    const res = await app.inject({
      method: "PATCH",
      url: `/v1/communities/${a.id}`,
      headers: authHeaders(token),
      payload: { slug: "slug-b" }
    });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error.code, "CONFLICT");
    await app.close();
  });
});

describe("Community HTTP API — cross-wallet isolation", () => {
  it("a second wallet cannot see or touch the first wallet's community", async () => {
    const { app, authzRepo, communityRepo } = makeApp();
    const first = await tokenFor(app, TEST_CLIENT_KEYPAIR);
    const second = await tokenFor(app, TEST_OTHER_KEYPAIR);

    const created = await communityRepo.create({
      name: "First Guild",
      slug: "first-guild"
    });
    // Only the FIRST wallet's member holds permissions.
    authzRepo.set(
      created.id,
      first.walletId,
      activeMemberContext(["community:read", "community:update"])
    );

    // Second wallet: get → 404, patch → 404.
    for (const [method, payload] of [
      ["GET", undefined],
      ["PATCH", { name: "Taken" }]
    ] as const) {
      const res = await app.inject({
        method,
        url: `/v1/communities/${created.id}`,
        headers: authHeaders(second.token),
        ...(payload ? { payload } : {})
      });
      assert.equal(res.statusCode, 404, `${method} as second wallet`);
    }

    // Listing is wallet-scoped: second wallet's accessible repo call
    // carries ITS walletId — the first community cannot appear.
    const list = await app.inject({
      method: "GET",
      url: "/v1/communities",
      headers: authHeaders(second.token)
    });
    assert.equal(list.statusCode, 200);
    assert.deepEqual(list.json().items, []);
    await app.close();
  });
});

describe("Community HTTP API — error envelope", () => {
  it("returns consistent error shape with correlation id", async () => {
    const { app } = makeApp();
    const { token } = await tokenFor(app);
    const res = await app.inject({
      method: "GET",
      url: "/v1/communities/not-there",
      headers: {
        ...authHeaders(token),
        "x-correlation-id": "test-corr-123"
      }
    });
    assert.equal(res.statusCode, 404);
    const body = res.json();
    assert.equal(body.error.code, "RESOURCE_NOT_FOUND");
    assert.equal(typeof body.error.message, "string");
    assert.equal(body.error.correlationId, "test-corr-123");
    await app.close();
  });
});
