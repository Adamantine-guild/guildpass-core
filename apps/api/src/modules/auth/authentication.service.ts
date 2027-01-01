import { AppError } from "../../errors/app-error.js";
import type { AuthConfig } from "../../config.js";
import type { AuthChallengeRepository } from "./challenge.repository.js";
import type { WalletService } from "../wallets/wallet.service.js";
import type { SessionService } from "./session.service.js";
import type {
  AuthenticationResult,
  IssueChallengeResult
} from "./types.js";
import {
  buildChallengeTransaction,
  parseClientAccount,
  readChallengeClaims,
  verifyChallengeTransaction
} from "./stellar-challenge.js";

/**
 * SEP-10 wallet authentication application service.
 *
 * Orchestrates the challenge lifecycle:
 *
 *   issueChallenge  → build + persist a single-use challenge
 *   authenticate    → parse claims → load challenge → verify binding →
 *                     verify structure & signatures → atomically consume
 *                     → ensure wallet → issue session token
 *
 * Consumption is the LAST gate before identity issuance: malformed or
 * badly-signed submissions are rejected WITHOUT burning a legitimate
 * challenge, while the atomic consume remains the authoritative
 * replay-prevention boundary. A challenge is only consumed once its
 * transaction has fully verified; concurrent valid submissions race on
 * the consume and exactly one wins. Trade-off: if wallet persistence or
 * token issuance fails AFTER consumption, the challenge is spent and the
 * client must request a new one — acceptable, since both failures are
 * infrastructure errors, not attacker-controlled outcomes.
 */
export class AuthenticationService {
  constructor(
    private readonly config: AuthConfig,
    private readonly challenges: AuthChallengeRepository,
    private readonly wallets: WalletService,
    private readonly sessions: SessionService
  ) {}

  async issueChallenge(params: {
    account: unknown;
    homeDomain?: unknown;
    clientDomain?: unknown;
    memo?: unknown;
  }): Promise<IssueChallengeResult> {
    const { address } = parseClientAccount(params.account);

    // Optional home_domain must match the single configured domain.
    if (params.homeDomain !== undefined && params.homeDomain !== null) {
      if (
        typeof params.homeDomain !== "string" ||
        params.homeDomain.trim().toLowerCase() !== this.config.homeDomain
      ) {
        throw new AppError(
          "VALIDATION_FAILED",
          "The requested home domain is not served by this authentication endpoint."
        );
      }
    }

    // memo is not supported: sub-account separation via memos is a
    // documented MVP limitation.
    if (params.memo !== undefined && params.memo !== null && params.memo !== "") {
      throw new AppError(
        "VALIDATION_FAILED",
        "Memo-scoped authentication is not supported."
      );
    }
    // client_domain verification is not supported; reject rather than
    // silently ignore a security-relevant parameter.
    if (
      params.clientDomain !== undefined &&
      params.clientDomain !== null &&
      params.clientDomain !== ""
    ) {
      throw new AppError(
        "VALIDATION_FAILED",
        "client_domain verification is not supported."
      );
    }

    const built = buildChallengeTransaction({
      serverSecret: this.config.serverSecret,
      serverAddress: this.config.serverAddress,
      clientAddress: address,
      homeDomain: this.config.homeDomain,
      webAuthDomain: this.config.webAuthDomain,
      networkPassphrase: this.config.networkPassphrase,
      ttlSeconds: this.config.challengeTtlSeconds
    });

    await this.challenges.create({
      accountAddress: address,
      homeDomain: this.config.homeDomain,
      nonce: built.nonce,
      network: this.config.networkPassphrase,
      expiresAt: built.expiresAt
    });

    return {
      transaction: built.xdr,
      networkPassphrase: this.config.networkPassphrase
    };
  }

  async authenticate(signedTransactionXdr: unknown): Promise<AuthenticationResult> {
    // 1. Recover unverified claims for the challenge lookup.
    const claims = readChallengeClaims(
      signedTransactionXdr,
      this.config.networkPassphrase
    );
    if (!claims.nonce) {
      throw new AppError("VALIDATION_FAILED", "The transaction is not a valid auth challenge.");
    }

    // 2. Locate the persisted challenge and verify binding fields.
    const record = await this.challenges.findByNonce(
      claims.nonce,
      this.config.networkPassphrase
    );
    const now = new Date();
    if (
      !record ||
      record.accountAddress !== claims.clientAddress ||
      record.homeDomain !== this.config.homeDomain ||
      record.network !== this.config.networkPassphrase ||
      record.consumedAt !== null ||
      record.expiresAt.getTime() <= now.getTime()
    ) {
      throw new AppError(
        "VALIDATION_FAILED",
        "The authentication challenge is invalid, expired, or already used."
      );
    }

    // 3. Full structural + signature verification against the stored
    //    challenge parameters — BEFORE consumption, so invalid
    //    submissions cannot burn a legitimate challenge.
    const verified = verifyChallengeTransaction(signedTransactionXdr, {
      serverAddress: this.config.serverAddress,
      serverSecret: this.config.serverSecret,
      homeDomain: this.config.homeDomain,
      webAuthDomain: this.config.webAuthDomain,
      networkPassphrase: this.config.networkPassphrase,
      challengeTtlSeconds: this.config.challengeTtlSeconds,
      nonce: record.nonce
    });

    // 4. Atomically consume — the authoritative single-use / replay gate.
    //    Only a fully-verified challenge can reach this point.
    const consumed = await this.challenges.consume(record.id, new Date());
    if (!consumed) {
      throw new AppError(
        "VALIDATION_FAILED",
        "The authentication challenge is invalid, expired, or already used."
      );
    }

    // Identity is the base ed25519 G... account. Muxed (M...) accounts
    // are rejected during verification — they are not a supported
    // identity mode (see stellar-challenge.ts).
    const wallet = await this.wallets.ensure(verified.baseAddress, this.config.networkPassphrase);

    // 5. Issue the session token for the wallet identity.
    const session = await this.sessions.issueToken({
      address: wallet.address,
      network: wallet.network
    });

    return {
      token: session.token,
      expiresIn: this.config.tokenTtlSeconds,
      expiresAt: session.expiresAt.toISOString(),
      wallet: {
        id: wallet.id,
        address: wallet.address,
        network: wallet.network
      }
    };
  }
}
