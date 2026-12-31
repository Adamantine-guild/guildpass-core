import type { AuthChallengeRecord } from "./types.js";

/**
 * Persistence boundary for SEP-10 auth challenges.
 *
 * Implementations must provide atomic single-use consumption: concurrent
 * attempts to consume the same challenge must not both succeed. The
 * canonical implementation uses a conditional UPDATE
 * (`consumedAt IS NULL AND expiresAt > now`).
 */
export interface AuthChallengeRepository {
  create(record: {
    accountAddress: string;
    homeDomain: string;
    nonce: string;
    network: string;
    expiresAt: Date;
  }): Promise<AuthChallengeRecord>;

  /**
   * Finds a challenge by nonce within a network. Returns the record in
   * any state (consumed/expired) — callers decide validity.
   */
  findByNonce(nonce: string, network: string): Promise<AuthChallengeRecord | null>;

  /**
   * Atomically marks an unconsumed, unexpired challenge as consumed.
   * Returns true exactly once per challenge.
   */
  consume(id: string, now?: Date): Promise<boolean>;
}
