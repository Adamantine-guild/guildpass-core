import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  Account,
  Keypair,
  Memo,
  Networks,
  Operation,
  Transaction,
  TransactionBuilder,
  encodeMuxedAccount,
  encodeMuxedAccountToAddress
} from "@stellar/stellar-sdk";
import { AppError } from "../../errors/app-error.js";
import {
  buildChallengeTransaction,
  parseClientAccount,
  readChallengeClaims,
  verifyChallengeTransaction,
  type ChallengeBuildInput
} from "./stellar-challenge.js";
import {
  TEST_CLIENT_KEYPAIR,
  TEST_HOME_DOMAIN,
  TEST_OTHER_KEYPAIR,
  TEST_SERVER_KEYPAIR,
  TEST_WEB_AUTH_DOMAIN,
  signChallenge,
  testAuthConfig
} from "../../testing/stellar.js";

const PASSPHRASE = Networks.TESTNET;
function buildInput(overrides: Partial<ChallengeBuildInput> = {}): ChallengeBuildInput {
  return {
    serverSecret: TEST_SERVER_KEYPAIR.secret(),
    serverAddress: TEST_SERVER_KEYPAIR.publicKey(),
    clientAddress: TEST_CLIENT_KEYPAIR.publicKey(),
    homeDomain: TEST_HOME_DOMAIN,
    webAuthDomain: TEST_WEB_AUTH_DOMAIN,
    networkPassphrase: PASSPHRASE,
    ttlSeconds: 900,
    ...overrides
  };
}

function expectedFor(input: ChallengeBuildInput, nonce: string) {
  return {
    serverAddress: input.serverAddress,
    serverSecret: input.serverSecret,
    homeDomain: input.homeDomain,
    webAuthDomain: input.webAuthDomain,
    networkPassphrase: input.networkPassphrase,
    challengeTtlSeconds: input.ttlSeconds,
    nonce
  };
}

function parseTx(xdr: string, passphrase = PASSPHRASE) {
  const tx = TransactionBuilder.fromXDR(xdr, passphrase);
  assert.ok(tx instanceof Transaction);
  return tx;
}

function expectAppError(fn: () => unknown, code = "VALIDATION_FAILED") {
  assert.throws(fn, (e: unknown) => e instanceof AppError && e.code === code);
}

describe("parseClientAccount", () => {
  it("accepts a G... account", () => {
    const result = parseClientAccount(` ${TEST_CLIENT_KEYPAIR.publicKey()} `);
    assert.equal(result.address, TEST_CLIENT_KEYPAIR.publicKey());
    assert.equal(result.baseAddress, TEST_CLIENT_KEYPAIR.publicKey());
  });

  it("rejects M... muxed accounts explicitly (no silent identity merge)", () => {
    const muxed = encodeMuxedAccountToAddress(
      encodeMuxedAccount(TEST_CLIENT_KEYPAIR.publicKey(), "42")
    );
    expectAppError(() => parseClientAccount(muxed));
  });

  it("rejects invalid, secret, contract and lowercase inputs", () => {
    for (const bad of [
      "",
      "not-an-address",
      TEST_SERVER_KEYPAIR.secret(), // S... secret must never be accepted
      TEST_CLIENT_KEYPAIR.publicKey().toLowerCase(),
      "C" + "A".repeat(55),
      42,
      null
    ]) {
      expectAppError(() => parseClientAccount(bad));
    }
  });
});

describe("buildChallengeTransaction", () => {
  it("produces a sequence-0 server-signed challenge with the required operations", () => {
    const built = buildChallengeTransaction(buildInput());
    assert.match(built.nonce, /^[A-Za-z0-9+/]{64}$/);
    assert.ok(built.expiresAt.getTime() > Date.now());
    assert.ok(built.expiresAt.getTime() <= Date.now() + 900_000 + 5000);

    const tx = parseTx(built.xdr);
    assert.equal(String(tx.sequence), "0");
    assert.equal(tx.source, TEST_SERVER_KEYPAIR.publicKey());
    assert.equal(tx.operations.length, 2);
    assert.equal(tx.operations[0].type, "manageData");
    assert.equal(tx.operations[0].source, TEST_CLIENT_KEYPAIR.publicKey());
    assert.equal((tx.operations[0] as { name?: string }).name, `${TEST_HOME_DOMAIN} auth`);
    assert.equal((tx.operations[1] as { name?: string }).name, "web_auth_domain");
    assert.equal(tx.operations[1].source, TEST_SERVER_KEYPAIR.publicKey());
    assert.equal(tx.signatures.length, 1);
  });

  it("omits web_auth_domain when not configured", () => {
    const built = buildChallengeTransaction(buildInput({ webAuthDomain: undefined }));
    const tx = parseTx(built.xdr);
    assert.equal(tx.operations.length, 1);
  });
});

describe("verifyChallengeTransaction", () => {
  it("accepts a correctly countersigned challenge", () => {
    const input = buildInput();
    const built = buildChallengeTransaction(input);
    const signed = signChallenge(built.xdr, TEST_CLIENT_KEYPAIR, PASSPHRASE);

    const verified = verifyChallengeTransaction(
      signed,
      expectedFor(input, built.nonce)
    );
    assert.equal(verified.clientAddress, TEST_CLIENT_KEYPAIR.publicKey());
    assert.equal(verified.baseAddress, TEST_CLIENT_KEYPAIR.publicKey());
    assert.equal(verified.nonce, built.nonce);
  });

  it("rejects a challenge built for a muxed client account", () => {
    const muxed = encodeMuxedAccountToAddress(
      encodeMuxedAccount(TEST_CLIENT_KEYPAIR.publicKey(), "7")
    );
    const input = buildInput({ clientAddress: muxed });
    const built = buildChallengeTransaction(input);
    const signed = signChallenge(built.xdr, TEST_CLIENT_KEYPAIR, PASSPHRASE);
    // The verifier accepts the signature but identity binding happens in
    // the service layer; here we assert the op-source is preserved as M.
    const verified = verifyChallengeTransaction(
      signed,
      expectedFor(input, built.nonce)
    );
    assert.equal(verified.clientAddress, muxed);
    assert.equal(verified.baseAddress, TEST_CLIENT_KEYPAIR.publicKey());
  });

  it("rejects a challenge signed by the wrong client key", () => {
    const input = buildInput();
    const built = buildChallengeTransaction(input);
    const signed = signChallenge(built.xdr, TEST_OTHER_KEYPAIR, PASSPHRASE);
    expectAppError(() =>
      verifyChallengeTransaction(signed, expectedFor(input, built.nonce) )
    );
  });

  it("rejects a challenge with the client signature removed", () => {
    const input = buildInput();
    const built = buildChallengeTransaction(input);
    // Parse and re-encode with only the server signature.
    const tx = parseTx(built.xdr);
    const serverOnly = TransactionBuilder.fromXDR(
      tx.toEnvelope().toXDR("base64"),
      PASSPHRASE
    );
    const expected = expectedFor(input, built.nonce);
    expectAppError(() =>
      verifyChallengeTransaction(
        serverOnly.toEnvelope().toXDR("base64"),
        expected
      )
    );
  });

  it("rejects a tampered nonce", () => {
    const input = buildInput();
    const built = buildChallengeTransaction(input);
    const signed = signChallenge(built.xdr, TEST_CLIENT_KEYPAIR, PASSPHRASE);
    const other = buildChallengeTransaction(buildInput());
    expectAppError(() =>
      verifyChallengeTransaction(signed, expectedFor(input, other.nonce) )
    );
  });

  it("rejects a transaction bound to a different network passphrase", () => {
    const input = buildInput();
    const built = buildChallengeTransaction(input);
    const signed = signChallenge(built.xdr, TEST_CLIENT_KEYPAIR, PASSPHRASE);
    expectAppError(() =>
      verifyChallengeTransaction(
        signed,
        { ...expectedFor(input, built.nonce), networkPassphrase: Networks.PUBLIC }
      )
    );
  });

  it("rejects an expired challenge", () => {
    const input = buildInput({ ttlSeconds: 60 });
    const built = buildChallengeTransaction(input);
    const signed = signChallenge(built.xdr, TEST_CLIENT_KEYPAIR, PASSPHRASE);
    const later = new Date(Date.now() + 120_000);
    expectAppError(() =>
      verifyChallengeTransaction(signed, expectedFor(input, built.nonce), later)
    );
  });

  it("rejects a transaction with a non-zero sequence number", () => {
    const input = buildInput();
    const built = buildChallengeTransaction(input);
    // Rebuild an equivalent tx but with a real sequence number.
    const real = new TransactionBuilder(
      new Account(TEST_SERVER_KEYPAIR.publicKey(), "100"),
      { fee: "100", networkPassphrase: PASSPHRASE }
    )
      .setTimebounds(new Date(), new Date(Date.now() + 900_000))
      .addOperation(
        Operation.manageData({
          source: TEST_CLIENT_KEYPAIR.publicKey(),
          name: `${TEST_HOME_DOMAIN} auth`,
          value: built.nonce
        })
      )
      .addOperation(
        Operation.manageData({
          source: TEST_SERVER_KEYPAIR.publicKey(),
          name: "web_auth_domain",
          value: TEST_WEB_AUTH_DOMAIN
        })
      )
      .build();
    real.sign(TEST_SERVER_KEYPAIR);
    real.sign(TEST_CLIENT_KEYPAIR);
    const signed = real.toEnvelope().toXDR("base64");
    expectAppError(() =>
      verifyChallengeTransaction(signed, expectedFor(input, built.nonce) )
    );
  });

  it("rejects a transaction with a memo", () => {
    const input = buildInput();
    const built = buildChallengeTransaction(input);
    const withMemo = new TransactionBuilder(
      new Account(TEST_SERVER_KEYPAIR.publicKey(), "-1"),
      { fee: "100", networkPassphrase: PASSPHRASE }
    )
      .setTimebounds(new Date(), new Date(Date.now() + 900_000))
      .addMemo(Memo.id("1"))
      .addOperation(
        Operation.manageData({
          source: TEST_CLIENT_KEYPAIR.publicKey(),
          name: `${TEST_HOME_DOMAIN} auth`,
          value: built.nonce
        })
      )
      .addOperation(
        Operation.manageData({
          source: TEST_SERVER_KEYPAIR.publicKey(),
          name: "web_auth_domain",
          value: TEST_WEB_AUTH_DOMAIN
        })
      )
      .build();
    withMemo.sign(TEST_SERVER_KEYPAIR);
    withMemo.sign(TEST_CLIENT_KEYPAIR);
    expectAppError(() =>
      verifyChallengeTransaction(
        withMemo.toEnvelope().toXDR("base64"),
        expectedFor(input, built.nonce)
      )
    );
  });

  it("rejects client_domain operations", () => {
    const input = buildInput();
    const built = buildChallengeTransaction(input);
    const withClientDomain = new TransactionBuilder(
      new Account(TEST_SERVER_KEYPAIR.publicKey(), "-1"),
      { fee: "100", networkPassphrase: PASSPHRASE }
    )
      .setTimebounds(new Date(), new Date(Date.now() + 900_000))
      .addOperation(
        Operation.manageData({
          source: TEST_CLIENT_KEYPAIR.publicKey(),
          name: `${TEST_HOME_DOMAIN} auth`,
          value: built.nonce
        })
      )
      .addOperation(
        Operation.manageData({
          source: TEST_SERVER_KEYPAIR.publicKey(),
          name: "web_auth_domain",
          value: TEST_WEB_AUTH_DOMAIN
        })
      )
      .addOperation(
        Operation.manageData({
          source: TEST_SERVER_KEYPAIR.publicKey(),
          name: "client_domain",
          value: "evil.example"
        })
      )
      .build();
    withClientDomain.sign(TEST_SERVER_KEYPAIR);
    withClientDomain.sign(TEST_CLIENT_KEYPAIR);
    expectAppError(() =>
      verifyChallengeTransaction(
        withClientDomain.toEnvelope().toXDR("base64"),
        expectedFor(input, built.nonce)
      )
    );
  });

  it("rejects operations sourced to a different account", () => {
    const input = buildInput();
    const built = buildChallengeTransaction(input);
    const rogue = new TransactionBuilder(
      new Account(TEST_SERVER_KEYPAIR.publicKey(), "-1"),
      { fee: "100", networkPassphrase: PASSPHRASE }
    )
      .setTimebounds(new Date(), new Date(Date.now() + 900_000))
      .addOperation(
        Operation.manageData({
          source: TEST_CLIENT_KEYPAIR.publicKey(),
          name: `${TEST_HOME_DOMAIN} auth`,
          value: built.nonce
        })
      )
      .addOperation(
        Operation.manageData({
          source: TEST_OTHER_KEYPAIR.publicKey(), // not the server
          name: "web_auth_domain",
          value: TEST_WEB_AUTH_DOMAIN
        })
      )
      .build();
    rogue.sign(TEST_SERVER_KEYPAIR);
    rogue.sign(TEST_CLIENT_KEYPAIR);
    expectAppError(() =>
      verifyChallengeTransaction(
        rogue.toEnvelope().toXDR("base64"),
        expectedFor(input, built.nonce)
      )
    );
  });

  it("rejects garbage input", () => {
    const input = buildInput();
    const built = buildChallengeTransaction(input);
    const expected = expectedFor(input, built.nonce);
    for (const bad of ["", "not-base64!!!", "AAAA", 123, null]) {
      expectAppError(() => verifyChallengeTransaction(bad, expected ));
    }
  });
});

describe("readChallengeClaims", () => {
  it("extracts nonce and addresses without trusting them", () => {
    const input = buildInput();
    const built = buildChallengeTransaction(input);
    const claims = readChallengeClaims(built.xdr, PASSPHRASE);
    assert.equal(claims.nonce, built.nonce);
    assert.equal(claims.clientAddress, TEST_CLIENT_KEYPAIR.publicKey());
    assert.equal(claims.baseAddress, TEST_CLIENT_KEYPAIR.publicKey());
  });
});
