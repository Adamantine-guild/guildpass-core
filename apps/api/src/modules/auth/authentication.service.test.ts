import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Networks } from "@stellar/stellar-sdk";
import { AppError } from "../../errors/app-error.js";
import { AuthenticationService } from "./authentication.service.js";
import type { AuthChallengeRepository } from "./challenge.repository.js";
import type { AuthChallengeRecord } from "./types.js";
import { SessionService } from "./session.service.js";
import { WalletService } from "../wallets/wallet.service.js";
import type { Wallet, WalletRepository } from "../wallets/wallet.repository.js";
import {
  TEST_CLIENT_KEYPAIR,
  TEST_HOME_DOMAIN,
  TEST_OTHER_KEYPAIR,
  TEST_SERVER_KEYPAIR,
  testAuthConfig
} from "../../testing/stellar.js";
import { signChallenge } from "../../testing/stellar.js";

class FakeChallengeRepository implements AuthChallengeRepository {
  records: AuthChallengeRecord[] = [];
  private seq = 0;

  async create(record: {
    accountAddress: string;
    homeDomain: string;
    nonce: string;
    network: string;
    expiresAt: Date;
  }): Promise<AuthChallengeRecord> {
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
    return (
      this.records.find((r) => r.nonce === nonce && r.network === network) ?? null
    );
  }

  async consume(id: string, now: Date = new Date()) {
    if (this.failNextConsume) {
      this.failNextConsume = false;
      throw new Error("simulated database failure");
    }
    const row = this.records.find((r) => r.id === id);
    if (!row || row.consumedAt !== null || row.expiresAt.getTime() <= now.getTime()) {
      return false;
    }
    row.consumedAt = now;
    return true;
  }

  /** Test hook: make the next consume() call throw. */
  failNextConsume = false;
}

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
      ...input,
      createdAt: new Date(),
      updatedAt: new Date()
    };
    this.rows.set(key, row);
    return row;
  }
}

function makeService(config = testAuthConfig()) {
  const challenges = new FakeChallengeRepository();
  const walletRepo = new FakeWalletRepository();
  const wallets = new WalletService(walletRepo);
  const sessions = new SessionService(config, wallets);
  const service = new AuthenticationService(config, challenges, wallets, sessions);
  return { service, challenges, walletRepo, sessions, config };
}

async function issueAndSign(
  service: AuthenticationService,
  account = TEST_CLIENT_KEYPAIR.publicKey()
) {
  const issued = await service.issueChallenge({ account });
  const signed = signChallenge(issued.transaction, TEST_CLIENT_KEYPAIR);
  return { issued, signed };
}

describe("AuthenticationService.issueChallenge", () => {
  it("returns a challenge transaction and persists the record", async () => {
    const { service, challenges } = makeService();
    const issued = await service.issueChallenge({
      account: TEST_CLIENT_KEYPAIR.publicKey()
    });
    assert.ok(issued.transaction.length > 100);
    assert.equal(issued.networkPassphrase, Networks.TESTNET);
    assert.equal(challenges.records.length, 1);
    assert.equal(challenges.records[0].accountAddress, TEST_CLIENT_KEYPAIR.publicKey());
    assert.equal(challenges.records[0].homeDomain, TEST_HOME_DOMAIN);
  });

  it("rejects invalid accounts and unsupported params", async () => {
    const { service } = makeService();
    await assert.rejects(
      service.issueChallenge({ account: "bogus" }),
      (e: unknown) => e instanceof AppError && e.code === "VALIDATION_FAILED"
    );
    await assert.rejects(
      service.issueChallenge({
        account: TEST_CLIENT_KEYPAIR.publicKey(),
        homeDomain: "other.example.com"
      }),
      (e: unknown) => e instanceof AppError && e.code === "VALIDATION_FAILED"
    );
    await assert.rejects(
      service.issueChallenge({
        account: TEST_CLIENT_KEYPAIR.publicKey(),
        memo: "12345"
      }),
      (e: unknown) => e instanceof AppError && e.code === "VALIDATION_FAILED"
    );
    await assert.rejects(
      service.issueChallenge({
        account: TEST_CLIENT_KEYPAIR.publicKey(),
        clientDomain: "client.example.com"
      }),
      (e: unknown) => e instanceof AppError && e.code === "VALIDATION_FAILED"
    );
  });
});

describe("AuthenticationService.authenticate", () => {
  it("completes the full SEP-10 flow and returns a session token", async () => {
    const { service, sessions } = makeService();
    const { signed } = await issueAndSign(service);

    const result = await service.authenticate(signed);
    assert.ok(result.token.length > 20);
    assert.equal(result.expiresIn, 900);
    assert.equal(result.wallet.address, TEST_CLIENT_KEYPAIR.publicKey());
    assert.equal(result.wallet.network, Networks.TESTNET);

    const principal = await sessions.verifyAccessToken(result.token);
    assert.equal(principal.accountAddress, TEST_CLIENT_KEYPAIR.publicKey());
    assert.equal(principal.walletId, result.wallet.id);
  });

  it("does not burn a legitimate challenge on an invalid submission", async () => {
    const { service } = makeService();
    const issued = await service.issueChallenge({
      account: TEST_CLIENT_KEYPAIR.publicKey()
    });
    // Same challenge, wrongly signed — must be rejected WITHOUT consuming.
    const badSigned = signChallenge(issued.transaction, TEST_OTHER_KEYPAIR);
    await assert.rejects(
      service.authenticate(badSigned),
      (e: unknown) => e instanceof AppError && e.code === "VALIDATION_FAILED"
    );
    // The correctly signed version of the SAME challenge must still work.
    const goodSigned = signChallenge(issued.transaction, TEST_CLIENT_KEYPAIR);
    const result = await service.authenticate(goodSigned);
    assert.equal(result.wallet.address, TEST_CLIENT_KEYPAIR.publicKey());
  });

  it("does not burn a legitimate challenge on a corrupted submission", async () => {
    const { service } = makeService();
    const issued = await service.issueChallenge({
      account: TEST_CLIENT_KEYPAIR.publicKey()
    });
    // Corrupt the payload — fails parsing/verification before consumption.
    const corrupted =
      issued.transaction.slice(0, -8) +
      (issued.transaction.endsWith("A") ? "B" : "A") +
      issued.transaction.slice(-7);
    await assert.rejects(
      service.authenticate(corrupted),
      (e: unknown) => e instanceof AppError
    );
    // The intact challenge must still authenticate.
    const goodSigned = signChallenge(issued.transaction, TEST_CLIENT_KEYPAIR);
    const result = await service.authenticate(goodSigned);
    assert.ok(result.token);
  });

  it("propagates database failure during challenge consumption", async () => {
    const { service, challenges } = makeService();
    const { signed } = await issueAndSign(service);
    challenges.failNextConsume = true;
    await assert.rejects(service.authenticate(signed), /simulated database failure/);
    // Challenge remains unconsumed — a retry with a valid signature can succeed.
    const result = await service.authenticate(signed);
    assert.ok(result.token);
  });

  it("rejects replay of the same signed challenge", async () => {
    const { service } = makeService();
    const { signed } = await issueAndSign(service);
    await service.authenticate(signed);
    await assert.rejects(
      service.authenticate(signed),
      (e: unknown) => e instanceof AppError && e.code === "VALIDATION_FAILED"
    );
  });

  it("rejects concurrent consumption of the same challenge", async () => {
    const { service } = makeService();
    const { signed } = await issueAndSign(service);
    const results = await Promise.allSettled([
      service.authenticate(signed),
      service.authenticate(signed)
    ]);
    const succeeded = results.filter((r) => r.status === "fulfilled");
    assert.equal(succeeded.length, 1, "exactly one authentication may succeed");
  });

  it("rejects a challenge signed by a different wallet", async () => {
    const { service } = makeService();
    const issued = await service.issueChallenge({
      account: TEST_CLIENT_KEYPAIR.publicKey()
    });
    const signed = signChallenge(issued.transaction, TEST_OTHER_KEYPAIR);
    await assert.rejects(
      service.authenticate(signed),
      (e: unknown) => e instanceof AppError && e.code === "VALIDATION_FAILED"
    );
  });

  it("rejects garbage and non-challenge transactions", async () => {
    const { service } = makeService();
    for (const bad of ["", "AAAA", "not-xdr", 42, null]) {
      await assert.rejects(
        service.authenticate(bad),
        (e: unknown) => e instanceof AppError
      );
    }
  });

  it("rejects an expired persisted challenge", async () => {
    const { service, challenges } = makeService();
    const issued = await service.issueChallenge({
      account: TEST_CLIENT_KEYPAIR.publicKey()
    });
    const signed = signChallenge(issued.transaction, TEST_CLIENT_KEYPAIR);
    // Force the stored record to be expired.
    challenges.records[0].expiresAt = new Date(Date.now() - 1000);
    await assert.rejects(
      service.authenticate(signed),
      (e: unknown) => e instanceof AppError && e.code === "VALIDATION_FAILED"
    );
  });

  it("does not create community memberships or roles on authentication", async () => {
    const { service, walletRepo } = makeService();
    const { signed } = await issueAndSign(service);
    const result = await service.authenticate(signed);
    assert.ok(result.wallet.id);
    // Only the wallet row exists — no Member/Membership side effects are
    // possible through this service by construction.
    assert.equal(walletRepo.rows.size, 1);
  });

  it("reuses the same wallet identity across repeated authentications", async () => {
    const { service, walletRepo } = makeService();
    const first = await issueAndSign(service);
    const r1 = await service.authenticate(first.signed);
    const second = await issueAndSign(service);
    const r2 = await service.authenticate(second.signed);
    assert.equal(r1.wallet.id, r2.wallet.id);
    assert.equal(walletRepo.rows.size, 1);
  });
});
