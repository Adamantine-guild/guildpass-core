/**
 * Framework-independent contracts for wallet authentication and
 * session principals. No Prisma or Fastify types appear here.
 */

/**
 * The authenticated caller resolved from a verified session token.
 * Attached to protected requests by the authentication hook.
 */
export interface AuthenticatedPrincipal {
  /** Persistent Wallet record id. */
  walletId: string;
  /** Canonical base account address (always G...). */
  accountAddress: string;
  /** Stellar network passphrase the identity is bound to. */
  network: string;
  /** Unique session/token id (JWT jti). */
  sessionId: string;
}

/** Persisted SEP-10 challenge record (repository boundary type). */
export interface AuthChallengeRecord {
  id: string;
  accountAddress: string;
  homeDomain: string;
  nonce: string;
  network: string;
  expiresAt: Date;
  consumedAt: Date | null;
  createdAt: Date;
}

export interface IssueChallengeResult {
  /** XDR-encoded challenge transaction for the wallet to sign. */
  transaction: string;
  /** Stellar network passphrase (SEP-10 recommended field). */
  networkPassphrase: string;
}

export interface AuthenticationResult {
  token: string;
  /** Token lifetime in seconds. */
  expiresIn: number;
  /** ISO-8601 token expiry. */
  expiresAt: string;
  wallet: {
    id: string;
    address: string;
    network: string;
  };
}
