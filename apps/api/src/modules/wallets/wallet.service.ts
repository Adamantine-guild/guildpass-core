import { AppError } from "../../errors/app-error.js";
import type { Wallet, WalletRepository } from "./wallet.repository.js";

/**
 * Wallet application service. Owns identity canonicalisation and the
 * concurrency-safe "find or create" used after successful SEP-10
 * authentication.
 */
export class WalletService {
  constructor(private readonly wallets: WalletRepository) {}

  async findByAddress(address: string, network: string): Promise<Wallet | null> {
    return this.wallets.findByAddress(requireNonEmpty(address), requireNonEmpty(network));
  }

  /**
   * Returns the persistent wallet for (address, network), creating it on
   * first authentication. Concurrent first-time authentications are safe:
   * the loser's insert hits the unique constraint and falls back to the
   * winner's row.
   */
  async ensure(address: string, network: string): Promise<Wallet> {
    const canonicalAddress = requireNonEmpty(address);
    const canonicalNetwork = requireNonEmpty(network);

    const existing = await this.wallets.findByAddress(canonicalAddress, canonicalNetwork);
    if (existing) {
      return existing;
    }

    try {
      return await this.wallets.create({
        address: canonicalAddress,
        network: canonicalNetwork
      });
    } catch (error) {
      if (error instanceof AppError && error.code === "CONFLICT") {
        const winner = await this.wallets.findByAddress(canonicalAddress, canonicalNetwork);
        if (winner) {
          return winner;
        }
      }
      throw error;
    }
  }
}

function requireNonEmpty(value: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new AppError("VALIDATION_FAILED", "Wallet identity fields must be non-empty strings.");
  }
  return value;
}
