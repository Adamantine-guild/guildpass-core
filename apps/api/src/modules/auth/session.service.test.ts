import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { SignJWT } from "jose";
import { AppError } from "../../errors/app-error.js";
import type { WalletRepository } from "../wallets/wallet.repository.js";
import { SessionService } from "./session.service.js";
import { WalletService } from "../wallets/wallet.service.js";
import type { Wallet } from "../wallets/wallet.repository.js";
import {
  TEST_CLIENT_KEYPAIR,
  testAuthConfig
} from "../../testing/stellar.js";
import { Networks } from "@stellar/stellar-sdk";

class FakeWalletRepository implements WalletRepository {
  rows = new Map<string, Wallet>();
  async findByAddress(address: string, network: string) {
    return this.rows.get(`${address}:${network}`) ?? null;
  }
  async create(input: { address: string; network: string }) {
    const key = `${input.address}:${input.network}`;
    if (this.rows.has(key)) {
      throw new AppError("CONFLICT", "duplicate");
    }
    const row: Wallet = {
      id: `w-${this.rows.size + 1}`,
      address: input.address,
      network: input.network,
      createdAt: new Date(),
      updatedAt: new Date()
    };
    this.rows.set(key, row);
    return row;
  }
}

function makeServices(config = testAuthConfig()) {
  const repo = new FakeWalletRepository();
  const wallets = new WalletService(repo);
  const sessions = new SessionService(config, wallets);
  return { repo, wallets, sessions, config };
}

async function expectAuthError(promise: Promise<unknown>) {
  await assert.rejects(promise, (e: unknown) => {
    assert.ok(e instanceof AppError);
    assert.equal(e.code, "AUTHENTICATION_REQUIRED");
    return true;
  });
}

describe("SessionService", () => {
  it("issues and verifies a token, resolving the wallet principal", async () => {
    const { sessions, wallets } = makeServices();
    const wallet = await wallets.ensure(
      TEST_CLIENT_KEYPAIR.publicKey(),
      Networks.TESTNET
    );

    const { token, sessionId } = await sessions.issueToken({
      address: wallet.address,
      network: wallet.network
    });
    const principal = await sessions.verifyAccessToken(token);

    assert.equal(principal.walletId, wallet.id);
    assert.equal(principal.accountAddress, wallet.address);
    assert.equal(principal.network, Networks.TESTNET);
    assert.equal(principal.sessionId, sessionId);
  });

  it("rejects malformed tokens", async () => {
    const { sessions } = makeServices();
    for (const bad of ["", "   ", "not-a-jwt", "a.b", "a.b.c.d"]) {
      await expectAuthError(sessions.verifyAccessToken(bad));
    }
  });

  it("rejects expired tokens", async () => {
    const config = testAuthConfig();
    const { sessions } = makeServices(config);
    const secret = new TextEncoder().encode(config.tokenSecret);
    const expired = await new SignJWT({ network: Networks.TESTNET })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(config.tokenIssuer)
      .setAudience(config.tokenAudience)
      .setSubject(TEST_CLIENT_KEYPAIR.publicKey())
      .setJti("expired-session")
      .setIssuedAt(Math.floor(Date.now() / 1000) - 7200)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 3600)
      .sign(secret);

    await expectAuthError(sessions.verifyAccessToken(expired));
  });

  it("rejects tokens signed with a different secret", async () => {
    const config = testAuthConfig();
    const { sessions, wallets } = makeServices(config);
    await wallets.ensure(TEST_CLIENT_KEYPAIR.publicKey(), Networks.TESTNET);
    const wrongSecret = await new SignJWT({ network: Networks.TESTNET })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(config.tokenIssuer)
      .setAudience(config.tokenAudience)
      .setSubject(TEST_CLIENT_KEYPAIR.publicKey())
      .setJti("x")
      .setIssuedAt()
      .setExpirationTime("15m")
      .sign(new TextEncoder().encode("a-different-secret-0123456789abcdef"));

    await expectAuthError(sessions.verifyAccessToken(wrongSecret));
  });

  it("rejects tokens with a wrong issuer or audience", async () => {
    const config = testAuthConfig();
    const { sessions, wallets } = makeServices(config);
    await wallets.ensure(TEST_CLIENT_KEYPAIR.publicKey(), Networks.TESTNET);
    const secret = new TextEncoder().encode(config.tokenSecret);

    for (const claims of [
      { issuer: "evil-issuer", audience: config.tokenAudience },
      { issuer: config.tokenIssuer, audience: "evil-audience" }
    ]) {
      const token = await new SignJWT({ network: Networks.TESTNET })
        .setProtectedHeader({ alg: "HS256" })
        .setIssuer(claims.issuer)
        .setAudience(claims.audience)
        .setSubject(TEST_CLIENT_KEYPAIR.publicKey())
        .setJti("x")
        .setIssuedAt()
        .setExpirationTime("15m")
        .sign(secret);
      await expectAuthError(sessions.verifyAccessToken(token));
    }
  });

  it("rejects tokens using a different signing algorithm", async () => {
    const config = testAuthConfig();
    const { sessions, wallets } = makeServices(config);
    await wallets.ensure(TEST_CLIENT_KEYPAIR.publicKey(), Networks.TESTNET);
    const secret = new TextEncoder().encode(config.tokenSecret);
    const hs512 = await new SignJWT({ network: Networks.TESTNET })
      .setProtectedHeader({ alg: "HS512" })
      .setIssuer(config.tokenIssuer)
      .setAudience(config.tokenAudience)
      .setSubject(TEST_CLIENT_KEYPAIR.publicKey())
      .setJti("x")
      .setIssuedAt()
      .setExpirationTime("15m")
      .sign(secret);

    await expectAuthError(sessions.verifyAccessToken(hs512));
  });

  it("rejects tokens missing required claims", async () => {
    const config = testAuthConfig();
    const { sessions, wallets } = makeServices(config);
    await wallets.ensure(TEST_CLIENT_KEYPAIR.publicKey(), Networks.TESTNET);
    const secret = new TextEncoder().encode(config.tokenSecret);
    const noJti = await new SignJWT({ network: Networks.TESTNET })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(config.tokenIssuer)
      .setAudience(config.tokenAudience)
      .setSubject(TEST_CLIENT_KEYPAIR.publicKey())
      .setIssuedAt()
      .setExpirationTime("15m")
      .sign(secret);

    await expectAuthError(sessions.verifyAccessToken(noJti));
  });

  it("rejects a valid token whose wallet no longer exists", async () => {
    const { sessions } = makeServices();
    const config = testAuthConfig();
    const secret = new TextEncoder().encode(config.tokenSecret);
    const orphan = await new SignJWT({ network: Networks.TESTNET })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(config.tokenIssuer)
      .setAudience(config.tokenAudience)
      .setSubject(TEST_CLIENT_KEYPAIR.publicKey())
      .setJti("ghost")
      .setIssuedAt()
      .setExpirationTime("15m")
      .sign(secret);

    await expectAuthError(sessions.verifyAccessToken(orphan));
  });

  it("rejects tokens issued for a different network", async () => {
    const config = testAuthConfig();
    const { sessions, wallets } = makeServices(config);
    // Wallet exists only on testnet; token claims mainnet.
    await wallets.ensure(TEST_CLIENT_KEYPAIR.publicKey(), Networks.TESTNET);
    const secret = new TextEncoder().encode(config.tokenSecret);
    const mainnetToken = await new SignJWT({ network: Networks.PUBLIC })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(config.tokenIssuer)
      .setAudience(config.tokenAudience)
      .setSubject(TEST_CLIENT_KEYPAIR.publicKey())
      .setJti("cross-net")
      .setIssuedAt()
      .setExpirationTime("15m")
      .sign(secret);

    await expectAuthError(sessions.verifyAccessToken(mainnetToken));
  });
});
