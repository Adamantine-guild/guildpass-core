import { randomBytes } from "node:crypto";
import {
  Account,
  Keypair,
  Operation,
  Transaction,
  TransactionBuilder,
  extractBaseAddress
} from "@stellar/stellar-sdk";
import { AppError } from "../../errors/app-error.js";

/**
 * SEP-10 (Stellar Web Authentication) challenge transactions.
 *
 * This module is pure: it builds and verifies the special sequence-0
 * challenge transaction but performs no I/O. Persistence, replay
 * protection and token issuance live in the application services.
 *
 * Supported client account types:
 * - `G...` standard accounts ONLY.
 *
 * `M...` muxed accounts are explicitly REJECTED: resolving them to the
 * underlying base `G...` identity would silently merge distinct
 * sub-account identities, which is unsafe until the intended identity
 * model (e.g. `G...:memo`-style principals) is designed. Re-enable only
 * with that model.
 *
 * Account types NOT supported (documented deviations from full SEP-10):
 * - Muxed accounts (`M...`) — rejected, see above.
 * - Contract accounts (`C...`), pre-auth transactions, claimable
 *   balances, and other non-ed25519 StrKey types.
 * - `client_domain` operations are rejected if present.
 * - Transaction `memo` values are rejected (the challenge endpoints do
 *   not accept a `memo` parameter).
 * - Signer threshold evaluation requires Horizon; without it we require
 *   a valid master-key (`G...`) signature and do not evaluate
 *   on-chain signer weights. Accounts whose master key has zero weight
 *   are therefore not distinguishable — see the security documentation.
 *   This is a RESTRICTED authentication mode, not mainnet-ready
 *   unrestricted authentication.
 */

export interface ChallengeBuildInput {
  /** StrKey secret (S...) of the SEP-10 server account. */
  serverSecret: string;
  /** Public G... address of the server account. */
  serverAddress: string;
  /** Client account address as supplied by the wallet (G... or M...). */
  clientAddress: string;
  /** Configured SEP-1 home domain (e.g. "auth.guildpass.example"). */
  homeDomain: string;
  /** Optional web authentication domain advertised to clients. */
  webAuthDomain?: string;
  /** Stellar network passphrase the challenge is bound to. */
  networkPassphrase: string;
  /** Challenge lifetime in seconds (drives the tx time bounds). */
  ttlSeconds: number;
}

export interface BuiltChallenge {
  /** Base64 XDR transaction envelope for the wallet to countersign. */
  xdr: string;
  /** The 64-character base64 nonce embedded in the auth ManageData op. */
  nonce: string;
  /** Absolute expiry of the challenge. */
  expiresAt: Date;
}

export interface VerifiedChallenge {
  /** Client account address exactly as it appears as op source (G or M). */
  clientAddress: string;
  /** Base ed25519 account (G...) behind a possible M... address. */
  baseAddress: string;
  /** Nonce recovered from the auth ManageData operation. */
  nonce: string;
}

const NONCE_BYTES = 48;
const NONCE_PATTERN = /^[A-Za-z0-9+/]{64}$/;

function invalidChallenge(message: string): never {
  throw new AppError("VALIDATION_FAILED", message);
}

/**
 * Parses a client-supplied account parameter. Only canonical `G...`
 * ed25519 account addresses are accepted; `M...` muxed accounts are
 * rejected explicitly rather than silently resolved to their base
 * account (which would merge distinct sub-account identities).
 */
export function parseClientAccount(input: unknown): {
  address: string;
  baseAddress: string;
} {
  if (typeof input !== "string" || input.trim().length === 0) {
    invalidChallenge("A Stellar account address is required.");
  }
  const address = input.trim();

  if (address.startsWith("M")) {
    invalidChallenge(
      "Muxed (M...) accounts are not supported; use the underlying G... account."
    );
  }

  if (address.startsWith("G")) {
    try {
      const base = extractBaseAddress(address);
      if (base === address && base.startsWith("G")) {
        return { address, baseAddress: base };
      }
    } catch {
      // fall through to rejection
    }
    invalidChallenge("The account address is not a valid Stellar account.");
  }

  invalidChallenge("Only Stellar account (G...) addresses are supported.");
}

/**
 * Builds a SEP-10 challenge transaction signed by the server account.
 * The transaction has sequence number 0 and can never be submitted to
 * the Stellar network.
 */
export function buildChallengeTransaction(
  input: ChallengeBuildInput
): BuiltChallenge {
  const nonce = randomBytes(NONCE_BYTES).toString("base64");
  const issuedAt = new Date();
  const expiresAt = new Date(issuedAt.getTime() + input.ttlSeconds * 1000);

  const serverKeypair = Keypair.fromSecret(input.serverSecret);
  // Account sequence "-1" produces transaction sequence number "0",
  // the SEP-10 marker that the transaction cannot be executed on-chain.
  const serverAccount = new Account(input.serverAddress, "-1");

  const builder = new TransactionBuilder(serverAccount, {
    fee: "100",
    networkPassphrase: input.networkPassphrase
  })
    // SEP-10: time bounds {min: now, max: now + ttl}.
    .setTimebounds(issuedAt, expiresAt)
    .addOperation(
      Operation.manageData({
        source: input.clientAddress,
        name: `${input.homeDomain} auth`,
        value: nonce
      })
    );

  if (input.webAuthDomain) {
    builder.addOperation(
      Operation.manageData({
        source: input.serverAddress,
        name: "web_auth_domain",
        value: input.webAuthDomain
      })
    );
  }

  const transaction = builder.build();
  transaction.sign(serverKeypair);

  return {
    xdr: transaction.toEnvelope().toXDR("base64"),
    nonce,
    expiresAt
  };
}

/**
 * Minimally parses an untrusted transaction envelope to recover the
 * nonce and client account claims needed for challenge lookup. This is
 * NOT a verification step — every field must be re-verified by
 * {@link verifyChallengeTransaction} before it is trusted.
 */
export function readChallengeClaims(
  xdr: unknown,
  networkPassphrase: string
): { clientAddress: string; baseAddress: string; nonce: string } {
  if (typeof xdr !== "string" || xdr.trim().length === 0) {
    invalidChallenge("A signed challenge transaction is required.");
  }
  let parsed;
  try {
    parsed = TransactionBuilder.fromXDR(xdr.trim(), networkPassphrase);
  } catch {
    invalidChallenge("The submitted value is not a valid Stellar transaction.");
  }
  if (!(parsed instanceof Transaction)) {
    invalidChallenge("Fee-bump transactions are not valid auth challenges.");
  }
  const tx = parsed;
  const first = tx.operations?.[0];
  if (!first || first.type !== "manageData" || !first.source) {
    invalidChallenge("The transaction does not contain a challenge operation.");
  }
  const nonceValue =
    first.value instanceof Uint8Array
      ? new TextDecoder().decode(first.value)
      : "";
  const nonce = NONCE_PATTERN.test(nonceValue) ? nonceValue : "";
  let baseAddress = "";
  try {
    baseAddress = extractBaseAddress(first.source);
  } catch {
    // left empty; full verification rejects later
  }
  return { clientAddress: first.source, baseAddress, nonce };
}

interface ExpectedChallenge {
  serverAddress: string;
  serverSecret: string;
  homeDomain: string;
  webAuthDomain?: string;
  networkPassphrase: string;
  challengeTtlSeconds: number;
  nonce: string;
}

/**
 * Structurally verifies a countersigned challenge transaction and its
 * signatures. Does NOT check challenge persistence/expiry — that is the
 * caller's responsibility (the nonce is returned for lookup).
 *
 * Throws AppError(VALIDATION_FAILED) for any deviation; never throws
 * for ordinary invalid input.
 */
export function verifyChallengeTransaction(
  xdr: unknown,
  expected: ExpectedChallenge,
  now: Date = new Date()
): VerifiedChallenge {
  if (typeof xdr !== "string" || xdr.trim().length === 0) {
    invalidChallenge("A signed challenge transaction is required.");
  }

  let parsed;
  try {
    parsed = TransactionBuilder.fromXDR(xdr.trim(), expected.networkPassphrase);
  } catch {
    invalidChallenge("The submitted value is not a valid Stellar transaction.");
  }
  if (!(parsed instanceof Transaction)) {
    invalidChallenge("Fee-bump transactions are not valid auth challenges.");
  }
  const tx = parsed;

  // --- Envelope-level checks -------------------------------------------
  if (tx.source !== expected.serverAddress) {
    invalidChallenge("The transaction source is not the authentication server.");
  }
  if (String(tx.sequence) !== "0") {
    invalidChallenge("The transaction sequence number must be 0.");
  }

  const timeBounds = tx.timeBounds;
  if (!timeBounds) {
    invalidChallenge("The transaction must have time bounds.");
  }
  const nowSeconds = Math.floor(now.getTime() / 1000);
  const minTime = Number(timeBounds.minTime);
  const maxTime = Number(timeBounds.maxTime);
  if (!(minTime <= nowSeconds && nowSeconds <= maxTime)) {
    invalidChallenge("The challenge transaction has expired.");
  }
  // Epoch-second rounding can widen the encoded bounds by ~1s.
  if (maxTime - minTime > expected.challengeTtlSeconds + 2) {
    invalidChallenge("The challenge transaction time bounds are too wide.");
  }

  const memoType = (tx as { memo?: { type?: string } }).memo?.type;
  if (memoType !== undefined && memoType !== "memoNone" && memoType !== "none") {
    invalidChallenge("The challenge transaction must not have a memo.");
  }

  // --- Operation checks --------------------------------------------------
  const operations = tx.operations;
  if (!operations || operations.length === 0) {
    invalidChallenge("The transaction must contain at least one operation.");
  }

  const first = operations[0];
  if (first.type !== "manageData" || !first.source) {
    invalidChallenge("The first operation must be a ManageData operation with a source account.");
  }
  if (first.name !== `${expected.homeDomain} auth`) {
    invalidChallenge("The first operation key does not match the home domain.");
  }

  const nonceBytes = first.value;
  if (!(nonceBytes instanceof Uint8Array)) {
    invalidChallenge("The auth operation value must be a nonce.");
  }
  const nonce = new TextDecoder().decode(nonceBytes);
  if (!NONCE_PATTERN.test(nonce) || nonce !== expected.nonce) {
    invalidChallenge("The challenge nonce is missing or does not match.");
  }

  const clientAddress = first.source;
  let baseAddress: string;
  try {
    baseAddress = extractBaseAddress(clientAddress);
  } catch {
    invalidChallenge("The client account address is invalid.");
  }
  if (!baseAddress.startsWith("G")) {
    invalidChallenge("The client account must be an ed25519 account.");
  }

  for (const op of operations.slice(1)) {
    if (op.type !== "manageData") {
      invalidChallenge("All operations must be ManageData operations.");
    }
    if (op.name === "client_domain") {
      invalidChallenge("client_domain operations are not supported.");
    }
    if (op.source !== expected.serverAddress) {
      invalidChallenge("Additional operations must be sourced to the server account.");
    }
    if (op.name === "web_auth_domain") {
      const value =
        op.value instanceof Uint8Array
          ? new TextDecoder().decode(op.value)
          : "";
      if (!expected.webAuthDomain || value !== expected.webAuthDomain) {
        invalidChallenge("The web_auth_domain operation does not match the server configuration.");
      }
    }
  }

  // --- Signature checks ---------------------------------------------------
  const signatures = tx.signatures ?? [];
  const txHash = tx.hash();

  const serverKeypair = Keypair.fromSecret(expected.serverSecret);
  const serverHint = Buffer.from(serverKeypair.signatureHint());
  const serverSigs = signatures.filter((sig) =>
    Buffer.from(sig.hint.toXdrObject()).equals(serverHint)
  );
  if (serverSigs.length !== 1) {
    invalidChallenge("The transaction must carry exactly one server signature.");
  }
  if (!serverKeypair.verify(txHash, serverSigs[0].signature.toXdrObject())) {
    invalidChallenge("The server signature is invalid.");
  }

  const clientKeypair = Keypair.fromPublicKey(baseAddress);
  const clientHint = Buffer.from(clientKeypair.signatureHint());
  const clientSigned = signatures.some((sig) => {
    if (!Buffer.from(sig.hint.toXdrObject()).equals(clientHint)) {
      return false;
    }
    return clientKeypair.verify(txHash, sig.signature.toXdrObject());
  });
  if (!clientSigned) {
    invalidChallenge("The transaction is not signed by the client account.");
  }

  return { clientAddress, baseAddress, nonce };
}
