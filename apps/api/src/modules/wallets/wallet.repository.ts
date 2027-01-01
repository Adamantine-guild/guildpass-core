/**
 * Wallet identity contracts. A Wallet is a persistent, network-scoped
 * Stellar account identity — it exists independently of any community
 * membership and is created lazily on first successful authentication.
 */

export interface Wallet {
  id: string;
  /** Canonical base account address (G...). */
  address: string;
  /** Stellar network passphrase binding this identity. */
  network: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreateWalletInput {
  address: string;
  network: string;
}

export interface WalletRepository {
  findByAddress(address: string, network: string): Promise<Wallet | null>;
  /**
   * Persists a new wallet identity. Implementations must surface
   * duplicate (address, network) inserts as AppError CONFLICT so callers
   * can fall back to a read — never check-then-create.
   */
  create(input: CreateWalletInput): Promise<Wallet>;
}
