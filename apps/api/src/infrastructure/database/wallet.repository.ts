import { Prisma, PrismaClient } from "@prisma/client";
import { AppError } from "../../errors/app-error.js";
import type { WalletRepository, Wallet, CreateWalletInput } from "../../modules/wallets/wallet.repository.js";

type WalletRow = {
  id: string;
  address: string;
  network: string;
  createdAt: Date;
  updatedAt: Date;
};

function toDomain(row: WalletRow): Wallet {
  return {
    id: row.id,
    address: row.address,
    network: row.network,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  };
}

/**
 * Prisma/PostgreSQL implementation of `WalletRepository`.
 *
 * Identity uniqueness is the `(address, network)` composite constraint;
 * P2002 violations map to `AppError(CONFLICT)` so `WalletService.ensure`
 * can safely fall back to the concurrently-created row.
 */
export class PrismaWalletRepository implements WalletRepository {
  constructor(
    private readonly prisma: PrismaClient | Prisma.TransactionClient
  ) {}

  async findByAddress(address: string, network: string): Promise<Wallet | null> {
    const row = await this.prisma.wallet.findUnique({
      where: { address_network: { address, network } }
    });
    return row ? toDomain(row) : null;
  }

  async create(input: CreateWalletInput): Promise<Wallet> {
    try {
      const row = await this.prisma.wallet.create({
        data: { address: input.address, network: input.network }
      });
      return toDomain(row);
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        throw new AppError(
          "CONFLICT",
          "A wallet identity for this address and network already exists."
        );
      }
      throw error;
    }
  }
}
