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
 *   authenticate    → parse claims → load challenge → atomically consume
 *                     → verify structure & signatures → ensure wallet →
 *                     issue session token
 *
 * Challenges are consumed BEFORE signature verification completes:
 * consumption is the replay gate, and a failed verification still burns
 * the challenge (single-use semantics). Expired or already-consumed
 * challenges can never produce a session.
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
    // client_domain is intentionally ignored: this server does not
    // perform client-domain verification (SEP-10 permits ignoring it).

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

    // 3. Atomically consume — the single-use / replay gate.
    const consumed = await this.challenges.consume(record.id, now);
    if (!consumed) {
      throw new AppError(
        "VALIDATION_FAILED",
        "The authentication challenge is invalid, expired, or already used."
      );
    }

    // 4. Full structural + signature verification against the stored
    //    challenge parameters.
    const verified = verifyChallengeTransaction(signedTransactionXdr, {
      serverAddress: this.config.serverAddress,
      serverSecret: this.config.serverSecret,
      homeDomain: this.config.homeDomain,
      webAuthDomain: this.config.webAuthDomain,
      networkPassphrase: this.config.networkPassphrase,
      challengeTtlSeconds: this.config.challengeTtlSeconds,
      nonce: record.nonce
    });

    // Identity is the base ed25519 account; an M... challenge resolves
    // to its underlying G... wallet identity.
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
