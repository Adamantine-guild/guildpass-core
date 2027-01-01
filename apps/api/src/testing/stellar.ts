import {
  Keypair,
  Networks,
  TransactionBuilder
} from "@stellar/stellar-sdk";
import type { AuthConfig } from "../config.js";

/**
 * Deterministic test fixtures for SEP-10 auth. These keys are throwaway
 * test credentials — never use them outside tests.
 */
export const TEST_SERVER_KEYPAIR = Keypair.fromSecret(
  "SAHUGYXZD6ZAJJJ3GPZGGL2SL4MSGEXRXKI6LHWXZY4B4XHDR77K4JES"
);
export const TEST_CLIENT_KEYPAIR = Keypair.fromSecret(
  "SAAYNDYN3CDJDC3JZ4ESLJFXJ45QEUPR34S665YSZAU37ZMM6LIGNWOM"
);
export const TEST_OTHER_KEYPAIR = Keypair.fromSecret(
  "SDXPMVPFHUHNRDSINITDPZYYPBREWK5IE4EUZSMJHVZY5MQXLXVACVAL"
);

/**
 * Dedicated keypairs for the Phase 05 end-to-end workflow suite.
 * They MUST NOT reuse TEST_CLIENT_KEYPAIR/TEST_OTHER_KEYPAIR: the
 * auth integration suite deletes wallet rows for those addresses
 * during cleanup, and parallel test files share one test database.
 */
export const TEST_E2E_KEYPAIR_A = Keypair.fromSecret(
  "SCKV224MG6GX7E5E3Y2COZFWT5VVOIMPAHTHAXVN5YE7PLV2SOHZ24ND"
);
export const TEST_E2E_KEYPAIR_B = Keypair.fromSecret(
  "SD6MICFNSFMPLHHSA7BON42GOFVNSECD3KOQ7URTCBLI32WKMNR2LMP6"
);
// Random per process: only the public address is needed for cleanup.
export const TEST_E2E_KEYPAIR_C = Keypair.random();

export const TEST_HOME_DOMAIN = "auth.test.guildpass";
export const TEST_WEB_AUTH_DOMAIN = "auth.test.guildpass";

export function testAuthConfig(overrides: Partial<AuthConfig> = {}): AuthConfig {
  return {
    network: "testnet",
    networkPassphrase: Networks.TESTNET,
    homeDomain: TEST_HOME_DOMAIN,
    webAuthDomain: TEST_WEB_AUTH_DOMAIN,
    serverSecret: TEST_SERVER_KEYPAIR.secret(),
    serverAddress: TEST_SERVER_KEYPAIR.publicKey(),
    tokenSecret: "test-only-token-secret-0123456789abcdef",
    tokenIssuer: "guildpass-test",
    tokenAudience: "guildpass-test-api",
    tokenTtlSeconds: 900,
    challengeTtlSeconds: 900,
    ...overrides
  };
}

/**
 * Countersigns an issued challenge XDR with the given client keypair,
 * exactly as a wallet would.
 */
export function signChallenge(
  challengeXdr: string,
  keypair: Keypair,
  networkPassphrase: string = Networks.TESTNET
): string {
  const tx = TransactionBuilder.fromXDR(
    challengeXdr,
    networkPassphrase
  ) as import("@stellar/stellar-sdk").Transaction;
  tx.sign(keypair);
  return tx.toEnvelope().toXDR("base64");
}
