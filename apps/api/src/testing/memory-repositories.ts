import type { Community } from "@guildpass/shared-types";
import { AppError } from "../errors/app-error.js";
import type { WalletRepository } from "../modules/wallets/wallet.repository.js";
import type { Wallet } from "../modules/wallets/wallet.repository.js";
import type { AuthChallengeRepository } from "../modules/auth/challenge.repository.js";
import type { AuthChallengeRecord } from "../modules/auth/types.js";
import type { CommunityRepository } from "../modules/communities/community.repository.js";
import type { CommunityBootstrapRepository } from "../modules/communities/community-bootstrap.repository.js";
import type { AccessibleCommunityRepository } from "../modules/communities/community-access.repository.js";
import type {
  CommunityTransactionScope,
  CommunityUnitOfWork
} from "../modules/communities/community-unit-of-work.js";
import type {
  AuthorisationRepository,
  CommunityAccessContext
} from "../modules/authorisation/authorisation.repository.js";

/**
 * In-memory fakes for HTTP-layer tests. They verify transport behaviour
 * (status codes, serialization, auth) — they are NOT evidence of
 * PostgreSQL behaviour; that is covered by the *.integration.test.ts
 * suites against a real database.
 */

export class MemoryChallengeRepository implements AuthChallengeRepository {
  records: AuthChallengeRecord[] = [];
  private seq = 0;
  async create(record: {
    accountAddress: string;
    homeDomain: string;
    nonce: string;
    network: string;
    expiresAt: Date;
  }) {
    const row: AuthChallengeRecord = {
      id: `ch-${++this.seq}`,
      ...record,
      consumedAt: null,
      createdAt: new Date()
    };
    this.records.push(row);
    return row;
  }
  async findByNonce(nonce: string, network: string) {
    return this.records.find((r) => r.nonce === nonce && r.network === network) ?? null;
  }
  async consume(id: string, now = new Date()) {
    const row = this.records.find((r) => r.id === id);
    if (!row || row.consumedAt !== null || row.expiresAt <= now) return false;
    row.consumedAt = now;
    return true;
  }
}

export class MemoryWalletRepository implements WalletRepository {
  rows = new Map<string, Wallet>();
  async findByAddress(address: string, network: string) {
    return this.rows.get(`${address}:${network}`) ?? null;
  }
  async create(input: { address: string; network: string }) {
    const key = `${input.address}:${input.network}`;
    if (this.rows.has(key)) throw new AppError("CONFLICT", "duplicate");
    const row: Wallet = {
      id: `w-${this.rows.size + 1}`,
      ...input,
      createdAt: new Date(),
      updatedAt: new Date()
    };
    this.rows.set(key, row);
    return row;
  }
}

export class InMemoryCommunityRepository implements CommunityRepository {
  rows = new Map<string, Community>();
  private seq = 0;

  async create(input: { name: string; slug: string }): Promise<Community> {
    if ([...this.rows.values()].some((r) => r.slug === input.slug)) {
      throw new AppError("CONFLICT", "A community with this slug already exists.");
    }
    const now = new Date(Date.UTC(2026, 0, 1) + this.seq++ * 1000);
    const row: Community = {
      id: `community-${this.seq}`,
      name: input.name,
      slug: input.slug,
      createdAt: now,
      updatedAt: now
    };
    this.rows.set(row.id, row);
    return row;
  }

  async findById(id: string) {
    return this.rows.get(id) ?? null;
  }

  async findBySlug(slug: string) {
    return [...this.rows.values()].find((r) => r.slug === slug) ?? null;
  }

  async list() {
    return { items: [...this.rows.values()], nextCursor: null };
  }

  async update(id: string, patch: { name?: string; slug?: string }) {
    const row = this.rows.get(id);
    if (!row) return null;
    if (
      patch.slug &&
      [...this.rows.values()].some((r) => r.slug === patch.slug && r.id !== id)
    ) {
      throw new AppError("CONFLICT", "A community with this slug already exists.");
    }
    const updated = { ...row, ...patch };
    this.rows.set(id, updated);
    return updated;
  }
}

/**
 * Fake bootstrap that records the call and simulates the Community row
 * only — bootstrap record verification belongs to the unit and
 * PostgreSQL integration suites.
 */
export class FakeCommunityBootstrapRepository
  implements CommunityBootstrapRepository
{
  calls: Array<
    Parameters<CommunityBootstrapRepository["createCommunityWithOwner"]>[0]
  > = [];
  /** When set, every call records then throws this error. */
  failWith: unknown = null;
  private seq = 0;

  async createCommunityWithOwner(
    input: Parameters<CommunityBootstrapRepository["createCommunityWithOwner"]>[0]
  ): Promise<Community> {
    this.calls.push(input);
    if (this.failWith) {
      throw this.failWith;
    }
    const now = new Date(Date.UTC(2026, 0, 1) + this.seq++ * 1000);
    return {
      id: `community-${this.seq}`,
      name: input.name,
      slug: input.slug,
      createdAt: now,
      updatedAt: now
    };
  }
}

export class FakeAccessibleCommunityRepository
  implements AccessibleCommunityRepository
{
  calls: Array<
    Parameters<AccessibleCommunityRepository["listAccessible"]>[0]
  > = [];
  page: { items: Community[]; nextCursor: string | null } = {
    items: [],
    nextCursor: null
  };

  async listAccessible(
    input: Parameters<AccessibleCommunityRepository["listAccessible"]>[0]
  ) {
    this.calls.push(input);
    return this.page;
  }
}

export class FakeAuthorisationRepository implements AuthorisationRepository {
  contexts = new Map<string, CommunityAccessContext>();

  set(communityId: string, walletId: string, ctx: CommunityAccessContext) {
    this.contexts.set(`${communityId}:${walletId}`, ctx);
  }

  async getAccessContext(communityId: string, walletId: string) {
    return (
      this.contexts.get(`${communityId}:${walletId}`) ?? {
        communityExists: false,
        member: null
      }
    );
  }
}

/** Active membership context granting the given permissions. */
export function activeMemberContext(
  permissions: string[]
): CommunityAccessContext {
  return {
    communityExists: true,
    member: {
      memberId: "member-1",
      permissions,
      membership: { state: "active", expiresAt: null }
    }
  };
}

/** Runs unit-of-work callbacks against the same in-memory repositories. */
export class InlineUnitOfWork implements CommunityUnitOfWork {
  constructor(
    private readonly authorisation: AuthorisationRepository,
    private readonly communities: CommunityRepository
  ) {}

  async run<T>(work: (scope: CommunityTransactionScope) => Promise<T>): Promise<T> {
    return work({
      authorisation: this.authorisation,
      communities: this.communities
    });
  }
}
