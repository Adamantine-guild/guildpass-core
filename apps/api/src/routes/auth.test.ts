import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { RateLimiter } from "@guildpass/rate-limit";
import { buildApp } from "../app.js";
import type { DatabaseClient } from "../infrastructure/database/client.js";
import { CommunityService } from "../modules/communities/community.service.js";
import type { CommunityRepository } from "../modules/communities/community.repository.js";
import type { Community } from "@guildpass/shared-types";
import { AuthenticationService } from "../modules/auth/authentication.service.js";
import { SessionService } from "../modules/auth/session.service.js";
import { WalletService } from "../modules/wallets/wallet.service.js";
import type { WalletRepository } from "../modules/wallets/wallet.repository.js";
import type { AuthChallengeRepository } from "../modules/auth/challenge.repository.js";
import type { AuthChallengeRecord } from "../modules/auth/types.js";
import { AppError } from "../errors/app-error.js";
import {
  TEST_CLIENT_KEYPAIR,
  testAuthConfig,
  signChallenge
} from "../testing/stellar.js";

const healthyDatabase: DatabaseClient = {
  $queryRaw: async () => [{ "?column?": 1 }]
};

class EmptyCommunityRepository implements CommunityRepository {
  async create(): Promise<Community> {
    throw new Error("unused");
  }
  async findById() {
    return null;
  }
  async findBySlug() {
    return null;
  }
  async list() {
    return { items: [] as Community[], nextCursor: null };
  }
  async update() {
    return null;
  }
}

class MemoryChallengeRepository implements AuthChallengeRepository {
  records: AuthChallengeRecord[] = [];
  private seq = 0;
  async create(record: {
    accountAddress: string;
    homeDomain: string;
    nonce: string;
    network: string;
    expiresAt: Date;
  }) {
    const row: AuthChallengeRecord = {
      id: `ch-${++this.seq}`,
      ...record,
      consumedAt: null,
      createdAt: new Date()
    };
    this.records.push(row);
    return row;
  }
  async findByNonce(nonce: string, network: string) {
    return this.records.find((r) => r.nonce === nonce && r.network === network) ?? null;
  }
  async consume(id: string, now = new Date()) {
    const row = this.records.find((r) => r.id === id);
    if (!row || row.consumedAt !== null || row.expiresAt <= now) return false;
    row.consumedAt = now;
    return true;
  }
}

class MemoryWalletRepository implements WalletRepository {
  rows = new Map<string, import("../modules/wallets/wallet.repository.js").Wallet>();
  async findByAddress(address: string, network: string) {
    return this.rows.get(`${address}:${network}`) ?? null;
  }
  async create(input: { address: string; network: string }) {
    const key = `${input.address}:${input.network}`;
    if (this.rows.has(key)) throw new AppError("CONFLICT", "duplicate");
    const row = {
      id: `w-${this.rows.size + 1}`,
      ...input,
      createdAt: new Date(),
      updatedAt: new Date()
    };
    this.rows.set(key, row);
    return row;
  }
}

interface TestApp {
  app: FastifyInstance;
  authentication: AuthenticationService;
  sessions: SessionService;
}

function makeApp(options: {
  challengeLimiter?: RateLimiter;
  verifyLimiter?: RateLimiter;
} = {}): TestApp {
  const config = testAuthConfig();
  const challenges = new MemoryChallengeRepository();
  const wallets = new WalletService(new MemoryWalletRepository());
  const sessions = new SessionService(config, wallets);
  const authentication = new AuthenticationService(
    config,
    challenges,
    wallets,
    sessions
  );

  const app = buildApp({
    database: healthyDatabase,
    services: {
      community: new CommunityService(new EmptyCommunityRepository()),
      wallets,
      authentication,
      sessions
    },
    authRateLimiters: {
      challenge: options.challengeLimiter,
      verify: options.verifyLimiter
    }
  });

  return { app, authentication, sessions };
}

describe("Auth HTTP endpoints", () => {
  it("GET /auth requires a valid account parameter", async () => {
    const { app } = makeApp();
    for (const url of ["/auth", "/auth?account=", "/auth?account=bogus"]) {
      const res = await app.inject({ method: "GET", url });
      assert.equal(res.statusCode, 400, url);
      assert.equal(res.json().error.code, "VALIDATION_FAILED");
    }
    await app.close();
  });

  it("GET /auth issues a challenge transaction", async () => {
    const { app } = makeApp();
    const res = await app.inject({
      method: "GET",
      url: `/auth?account=${TEST_CLIENT_KEYPAIR.publicKey()}`
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.ok(body.transaction.length > 100);
    assert.ok(typeof body.network_passphrase === "string");
    assert.ok(body.network_passphrase.length > 0);
    await app.close();
  });

  it("POST /auth rejects missing and malformed transactions", async () => {
    const { app } = makeApp();
    const noBody = await app.inject({ method: "POST", url: "/auth" });
    assert.equal(noBody.statusCode, 400);

    const badJson = await app.inject({
      method: "POST",
      url: "/auth",
      payload: { transaction: "not-valid-xdr" }
    });
    assert.equal(badJson.statusCode, 400);
    assert.equal(badJson.json().error.code, "VALIDATION_FAILED");
    await app.close();
  });

  it("completes challenge → sign → token → /auth/me flow", async () => {
    const { app } = makeApp();
    const challenge = await app.inject({
      method: "GET",
      url: `/auth?account=${TEST_CLIENT_KEYPAIR.publicKey()}`
    });
    const { transaction } = challenge.json();
    const signed = signChallenge(transaction, TEST_CLIENT_KEYPAIR);

    const auth = await app.inject({
      method: "POST",
      url: "/auth",
      payload: { transaction: signed }
    });
    assert.equal(auth.statusCode, 200);
    const { token, wallet } = auth.json();
    assert.ok(token.length > 20);
    assert.equal(wallet.address, TEST_CLIENT_KEYPAIR.publicKey());

    const me = await app.inject({
      method: "GET",
      url: "/auth/me",
      headers: { authorization: `Bearer ${token}` }
    });
    assert.equal(me.statusCode, 200);
    assert.equal(me.json().account, TEST_CLIENT_KEYPAIR.publicKey());
    assert.equal(me.json().sessionId.length > 0, true);

    // Replay of the same signed challenge must fail.
    const replay = await app.inject({
      method: "POST",
      url: "/auth",
      payload: { transaction: signed }
    });
    assert.equal(replay.statusCode, 400);
    await app.close();
  });

  it("GET /auth/me rejects missing and invalid credentials", async () => {
    const { app } = makeApp();
    const missing = await app.inject({ method: "GET", url: "/auth/me" });
    assert.equal(missing.statusCode, 401);
    assert.equal(missing.json().error.code, "AUTHENTICATION_REQUIRED");

    const invalid = await app.inject({
      method: "GET",
      url: "/auth/me",
      headers: { authorization: "Bearer garbage.token.here" }
    });
    assert.equal(invalid.statusCode, 401);

    const wrongScheme = await app.inject({
      method: "GET",
      url: "/auth/me",
      headers: { authorization: "Basic abc" }
    });
    assert.equal(wrongScheme.statusCode, 401);
    await app.close();
  });

  it("keeps /health and /ready public", async () => {
    const { app } = makeApp();
    assert.equal((await app.inject({ method: "GET", url: "/health" })).statusCode, 200);
    assert.equal((await app.inject({ method: "GET", url: "/ready" })).statusCode, 200);
    await app.close();
  });

  it("rate-limits challenge issuance per client", async () => {
    const { app } = makeApp({
      challengeLimiter: new RateLimiter({ limit: 2, windowMs: 60_000 })
    });
    const url = `/auth?account=${TEST_CLIENT_KEYPAIR.publicKey()}`;
    assert.equal((await app.inject({ method: "GET", url })).statusCode, 200);
    assert.equal((await app.inject({ method: "GET", url })).statusCode, 200);
    const third = await app.inject({ method: "GET", url });
    assert.equal(third.statusCode, 429);
    assert.equal(third.json().error.code, "RATE_LIMITED");
    await app.close();
  });
});
