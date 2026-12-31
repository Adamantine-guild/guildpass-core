import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "./config.js";
import { TEST_SERVER_KEYPAIR } from "./testing/stellar.js";
import { Networks } from "@stellar/stellar-sdk";

const FULL_AUTH_ENV = {
  STELLAR_AUTH_SECRET: TEST_SERVER_KEYPAIR.secret(),
  STELLAR_HOME_DOMAIN: "auth.example.com",
  AUTH_TOKEN_SECRET: "a-sufficiently-long-test-secret-0123456789"
};

describe("loadConfig authentication group", () => {
  it("returns auth: null when no auth variables are set", () => {
    const config = loadConfig({ NODE_ENV: "test" });
    assert.equal(config.auth, null);
  });

  it("builds a complete auth config with defaults", () => {
    const config = loadConfig({ ...FULL_AUTH_ENV });
    assert.ok(config.auth);
    assert.equal(config.auth.network, "testnet");
    assert.equal(config.auth.networkPassphrase, Networks.TESTNET);
    assert.equal(config.auth.homeDomain, "auth.example.com");
    assert.equal(config.auth.serverAddress, TEST_SERVER_KEYPAIR.publicKey());
    assert.equal(config.auth.tokenTtlSeconds, 900);
    assert.equal(config.auth.challengeTtlSeconds, 900);
    assert.equal(config.auth.tokenIssuer, "guildpass-core");
    assert.equal(config.auth.tokenAudience, "guildpass-core-api");
  });

  it("maps STELLAR_NETWORK=public to the public passphrase", () => {
    const config = loadConfig({
      ...FULL_AUTH_ENV,
      STELLAR_NETWORK: "public"
    });
    assert.equal(config.auth!.network, "public");
    assert.equal(
      config.auth!.networkPassphrase,
      "Public Global Stellar Network ; September 2015"
    );
  });

  it("supports an explicit custom network passphrase", () => {
    const config = loadConfig({
      ...FULL_AUTH_ENV,
      STELLAR_NETWORK: "custom",
      STELLAR_NETWORK_PASSPHRASE: "Private Test Network ; March 2024"
    });
    assert.equal(config.auth!.network, "custom");
    assert.equal(config.auth!.networkPassphrase, "Private Test Network ; March 2024");
  });

  it("rejects a partial auth configuration (fail closed)", () => {
    assert.throws(() =>
      loadConfig({ STELLAR_AUTH_SECRET: TEST_SERVER_KEYPAIR.secret() })
    );
    assert.throws(() => loadConfig({ STELLAR_HOME_DOMAIN: "auth.example.com" }));
    assert.throws(() => loadConfig({ AUTH_TOKEN_SECRET: "x".repeat(40) }));
  });

  it("rejects an invalid server secret without echoing it", () => {
    assert.throws(
      () =>
        loadConfig({
          ...FULL_AUTH_ENV,
          STELLAR_AUTH_SECRET: "not-a-real-secret-SUPERSECRET"
        }),
      (e: unknown) => {
        assert.ok(e instanceof Error);
        assert.ok(!e.message.includes("SUPERSECRET"));
        return true;
      }
    );
  });

  it("rejects a short token secret and out-of-range TTLs", () => {
    assert.throws(() =>
      loadConfig({ ...FULL_AUTH_ENV, AUTH_TOKEN_SECRET: "short" })
    );
    assert.throws(() =>
      loadConfig({ ...FULL_AUTH_ENV, AUTH_TOKEN_TTL_SECONDS: "99999" })
    );
    assert.throws(() =>
      loadConfig({ ...FULL_AUTH_ENV, AUTH_CHALLENGE_TTL_SECONDS: "0" })
    );
  });

  it("rejects an invalid home domain", () => {
    assert.throws(() =>
      loadConfig({ ...FULL_AUTH_ENV, STELLAR_HOME_DOMAIN: "Not A Domain!" })
    );
  });
});
