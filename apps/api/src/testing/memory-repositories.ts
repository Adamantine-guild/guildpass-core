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
import type { MemberRepository } from "../modules/administration/member.repository.js";
import type { RoleRepository } from "../modules/administration/role.repository.js";
import type {
  AdministrationTransactionScope,
  AdministrationUnitOfWork
} from "../modules/administration/unit-of-work.js";
import type {
  AdminCursor,
  MemberView,
  Membership,
  MembershipState,
  RoleAssignment,
  RoleDefinition
} from "../modules/administration/types.js";
import type { PassDefinitionRepository } from "../modules/passes/pass-definition.repository.js";
import type { PassRepository } from "../modules/passes/pass.repository.js";
import type {
  Pass,
  PassDefinition,
  PassRecordPage,
  PassState,
  PassWithHolder
} from "../modules/passes/types.js";
import type {
  PassTransactionScope,
  PassUnitOfWork
} from "../modules/passes/unit-of-work.js";
import { EFFECTIVE_ADMIN_PERMISSIONS } from "../modules/authorisation/permissions.js";
import { encodeCommunityCursor } from "../modules/communities/pagination.js";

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

// --- Administration fakes ---------------------------------------------------

interface FakeMemberRecord {
  id: string;
  communityId: string;
  walletId: string;
  createdAt: Date;
  updatedAt: Date;
  wallet: { id: string; address: string; network: string };
  membership: Membership | null;
}

/**
 * In-memory MemberRepository. Role assignments live in the paired
 * InMemoryRoleRepository; member views resolve them lazily via a
 * back-reference installed by `linkRoles`.
 */
export class InMemoryMemberRepository implements MemberRepository {
  records = new Map<string, FakeMemberRecord>();
  roleRepo: InMemoryRoleRepository | null = null;
  walletRepo: MemoryWalletRepository | null = null;
  private seq = 0;

  linkRoles(roles: InMemoryRoleRepository) {
    this.roleRepo = roles;
  }

  linkWallets(wallets: MemoryWalletRepository) {
    this.walletRepo = wallets;
  }

  private view(record: FakeMemberRecord): MemberView {
    const assignments = this.roleRepo
      ? [...this.roleRepo.assignments.values()].filter(
          (a) =>
            a.memberId === record.id && a.communityId === record.communityId
        )
      : [];
    const walletRow = this.walletRepo
      ? [...this.walletRepo.rows.values()].find((w) => w.id === record.walletId)
      : null;
    return {
      id: record.id,
      communityId: record.communityId,
      walletId: record.walletId,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      wallet: walletRow
        ? { id: walletRow.id, address: walletRow.address, network: walletRow.network }
        : record.wallet,
      membership: record.membership,
      roles: assignments.map((a) => {
        const role = this.roleRepo!.roles.get(a.roleDefinitionId);
        return { id: a.roleDefinitionId, name: role?.name ?? "?" };
      })
    };
  }

  async createWithMembership(input: {
    communityId: string;
    walletId: string;
    expiresAt?: Date | null;
  }): Promise<MemberView> {
    if (
      [...this.records.values()].some(
        (r) =>
          r.communityId === input.communityId && r.walletId === input.walletId
      )
    ) {
      throw new AppError(
        "CONFLICT",
        "This wallet is already a member of the community."
      );
    }
    const now = new Date(Date.UTC(2026, 0, 1) + this.seq * 1000);
    this.seq += 1;
    const record: FakeMemberRecord = {
      id: `member-${this.seq}`,
      communityId: input.communityId,
      walletId: input.walletId,
      createdAt: now,
      updatedAt: now,
      wallet: {
        id: input.walletId,
        address: `addr-${input.walletId}`,
        network: "testnet"
      },
      membership: {
        id: `membership-${this.seq}`,
        memberId: `member-${this.seq}`,
        state: "active",
        expiresAt: input.expiresAt ?? null,
        createdAt: now,
        updatedAt: now
      }
    };
    this.records.set(record.id, record);
    return this.view(record);
  }

  async findById(communityId: string, memberId: string) {
    const record = this.records.get(memberId);
    if (!record || record.communityId !== communityId) return null;
    return this.view(record);
  }

  async list(
    communityId: string,
    query: { cursor: AdminCursor | null; limit: number }
  ) {
    let items = [...this.records.values()]
      .filter((r) => r.communityId === communityId)
      .sort(
        (a, b) =>
          a.createdAt.getTime() - b.createdAt.getTime() ||
          a.id.localeCompare(b.id)
      );
    if (query.cursor) {
      items = items.filter(
        (r) =>
          r.createdAt.getTime() > query.cursor!.createdAt.getTime() ||
          (r.createdAt.getTime() === query.cursor!.createdAt.getTime() &&
            r.id > query.cursor!.id)
      );
    }
    const hasMore = items.length > query.limit;
    const page = hasMore ? items.slice(0, query.limit) : items;
    const last = page[page.length - 1];
    return {
      items: page.map((r) => this.view(r)),
      nextCursor:
        hasMore && last
          ? encodeCommunityCursor({
              createdAt: last.createdAt,
              id: last.id
            })
          : null
    };
  }

  async updateMembership(
    communityId: string,
    memberId: string,
    patch: { state?: MembershipState; expiresAt?: Date | null }
  ): Promise<Membership | null> {
    const record = this.records.get(memberId);
    if (!record || record.communityId !== communityId || !record.membership) {
      return null;
    }
    if (patch.state !== undefined) {
      record.membership.state = patch.state;
    }
    if (patch.expiresAt !== undefined) {
      record.membership.expiresAt = patch.expiresAt;
    }
    record.membership.updatedAt = new Date();
    return record.membership;
  }

  /** UNION of permissions across all of the member's role assignments. */
  async getMemberPermissions(
    communityId: string,
    memberId: string
  ): Promise<string[]> {
    const record = this.records.get(memberId);
    if (!record || record.communityId !== communityId) return [];
    const granted = new Set<string>();
    for (const a of this.roleRepo?.assignments.values() ?? []) {
      if (a.memberId !== record.id || a.communityId !== communityId) continue;
      for (const p of this.roleRepo!.roles.get(a.roleDefinitionId)
        ?.permissions ?? []) {
        granted.add(p);
      }
    }
    return [...granted];
  }

  async countEffectiveAdministrators(
    communityId: string,
    now: Date
  ): Promise<number> {
    const required = new Set<string>(EFFECTIVE_ADMIN_PERMISSIONS);
    let count = 0;
    for (const record of this.records.values()) {
      if (record.communityId !== communityId) continue;
      const m = record.membership;
      if (
        !m ||
        m.state !== "active" ||
        (m.expiresAt !== null && m.expiresAt.getTime() <= now.getTime())
      ) {
        continue;
      }
      const granted = new Set(
        await this.getMemberPermissions(communityId, record.id)
      );
      if ([...required].every((p) => granted.has(p))) count += 1;
    }
    return count;
  }

  async countDurableAdministrators(communityId: string): Promise<number> {
    const required = new Set<string>(EFFECTIVE_ADMIN_PERMISSIONS);
    let count = 0;
    for (const record of this.records.values()) {
      if (record.communityId !== communityId) continue;
      const m = record.membership;
      if (!m || m.state !== "active" || m.expiresAt !== null) continue;
      const granted = new Set(
        await this.getMemberPermissions(communityId, record.id)
      );
      if ([...required].every((p) => granted.has(p))) count += 1;
    }
    return count;
  }
}

/** In-memory RoleRepository with real uniqueness semantics. */
export class InMemoryRoleRepository implements RoleRepository {
  roles = new Map<string, RoleDefinition>();
  assignments = new Map<string, RoleAssignment>();
  private seq = 0;

  private key(communityId: string, name: string) {
    return `${communityId}:${name}`;
  }

  async create(input: {
    communityId: string;
    name: string;
    description: string | null;
    permissions: string[];
  }): Promise<RoleDefinition> {
    if (
      [...this.roles.values()].some(
        (r) => r.communityId === input.communityId && r.name === input.name
      )
    ) {
      throw new AppError(
        "CONFLICT",
        "A role with this name already exists in the community."
      );
    }
    this.seq += 1;
    const now = new Date(Date.UTC(2026, 0, 1) + this.seq * 1000);
    const role: RoleDefinition = {
      id: `role-${this.seq}`,
      communityId: input.communityId,
      name: input.name,
      description: input.description,
      permissions: [...input.permissions],
      createdAt: now,
      updatedAt: now
    };
    this.roles.set(role.id, role);
    return role;
  }

  async findById(communityId: string, roleId: string) {
    const role = this.roles.get(roleId);
    return role && role.communityId === communityId ? role : null;
  }

  async list(
    communityId: string,
    query: { cursor: AdminCursor | null; limit: number }
  ) {
    let items = [...this.roles.values()]
      .filter((r) => r.communityId === communityId)
      .sort(
        (a, b) =>
          a.createdAt.getTime() - b.createdAt.getTime() ||
          a.id.localeCompare(b.id)
      );
    if (query.cursor) {
      items = items.filter(
        (r) =>
          r.createdAt.getTime() > query.cursor!.createdAt.getTime() ||
          (r.createdAt.getTime() === query.cursor!.createdAt.getTime() &&
            r.id > query.cursor!.id)
      );
    }
    const hasMore = items.length > query.limit;
    const page = hasMore ? items.slice(0, query.limit) : items;
    const last = page[page.length - 1];
    return {
      items: page,
      nextCursor:
        hasMore && last
          ? encodeCommunityCursor({
              createdAt: last.createdAt,
              id: last.id
            })
          : null
    };
  }

  async update(
    communityId: string,
    roleId: string,
    patch: {
      name?: string;
      description?: string | null;
      permissions?: string[];
    }
  ) {
    const role = this.roles.get(roleId);
    if (!role || role.communityId !== communityId) return null;
    if (patch.name !== undefined) {
      const key = this.key(communityId, patch.name);
      const existing = [...this.roles.values()].find(
        (r) => this.key(r.communityId, r.name) === key && r.id !== roleId
      );
      if (existing) {
        throw new AppError(
          "CONFLICT",
          "A role with this name already exists in the community."
        );
      }
      role.name = patch.name;
    }
    if (patch.description !== undefined) role.description = patch.description;
    if (patch.permissions !== undefined) role.permissions = [...patch.permissions];
    role.updatedAt = new Date();
    return role;
  }

  async remove(communityId: string, roleId: string) {
    const role = this.roles.get(roleId);
    if (!role || role.communityId !== communityId) return false;
    this.roles.delete(roleId);
    for (const [key, a] of this.assignments) {
      if (a.roleDefinitionId === roleId) this.assignments.delete(key);
    }
    return true;
  }

  async assignRole(input: {
    communityId: string;
    memberId: string;
    roleDefinitionId: string;
  }): Promise<RoleAssignment> {
    const pairKey = `${input.memberId}:${input.roleDefinitionId}`;
    if (this.assignments.has(pairKey)) {
      throw new AppError("CONFLICT", "This role is already assigned to the member.");
    }
    this.seq += 1;
    const now = new Date(Date.UTC(2026, 0, 1) + this.seq * 1000);
    const assignment: RoleAssignment = {
      id: `assignment-${this.seq}`,
      memberId: input.memberId,
      roleDefinitionId: input.roleDefinitionId,
      communityId: input.communityId,
      createdAt: now,
      updatedAt: now
    };
    this.assignments.set(pairKey, assignment);
    return assignment;
  }

  async unassignRole(
    communityId: string,
    memberId: string,
    roleDefinitionId: string
  ) {
    const pairKey = `${memberId}:${roleDefinitionId}`;
    const assignment = this.assignments.get(pairKey);
    if (!assignment || assignment.communityId !== communityId) return false;
    this.assignments.delete(pairKey);
    return true;
  }
}

/**
 * Runs administration callbacks against in-memory repositories.
 * Snapshots and restores repository state on failure so rejected
 * transactions roll back like a real database transaction.
 */
export class InlineAdministrationUnitOfWork
  implements AdministrationUnitOfWork
{
  constructor(
    private readonly authorisation: AuthorisationRepository,
    private readonly members: MemberRepository,
    private readonly roles: RoleRepository,
    private readonly wallets: WalletRepository
  ) {}

  async run<T>(
    work: (scope: AdministrationTransactionScope) => Promise<T>
  ): Promise<T> {
    const snapshot = this.snapshot();
    try {
      return await work({
        authorisation: this.authorisation,
        members: this.members,
        roles: this.roles,
        wallets: this.wallets,
        lockCommunity: async () => {}
      });
    } catch (error) {
      this.restore(snapshot);
      throw error;
    }
  }

  private snapshot() {
    return {
      members:
        this.members instanceof InMemoryMemberRepository
          ? structuredClone(this.members.records)
          : null,
      roles:
        this.roles instanceof InMemoryRoleRepository
          ? {
              roles: structuredClone(this.roles.roles),
              assignments: structuredClone(this.roles.assignments)
            }
          : null,
      wallets:
        this.wallets instanceof MemoryWalletRepository
          ? structuredClone(this.wallets.rows)
          : null,
      authz:
        this.authorisation instanceof FakeAuthorisationRepository
          ? structuredClone(this.authorisation.contexts)
          : null
    };
  }

  private restore(snapshot: ReturnType<InlineAdministrationUnitOfWork["snapshot"]>) {
    if (snapshot.members && this.members instanceof InMemoryMemberRepository) {
      this.members.records = snapshot.members;
    }
    if (snapshot.roles && this.roles instanceof InMemoryRoleRepository) {
      this.roles.roles = snapshot.roles.roles;
      this.roles.assignments = snapshot.roles.assignments;
    }
    if (snapshot.wallets && this.wallets instanceof MemoryWalletRepository) {
      this.wallets.rows = snapshot.wallets;
    }
    if (snapshot.authz && this.authorisation instanceof FakeAuthorisationRepository) {
      this.authorisation.contexts = snapshot.authz;
    }
  }
}

// --- Pass fakes ---------------------------------------------------------------

/** In-memory PassDefinitionRepository with real uniqueness semantics. */
export class InMemoryPassDefinitionRepository
  implements PassDefinitionRepository
{
  definitions = new Map<string, PassDefinition>();
  private seq = 0;

  async create(input: {
    communityId: string;
    name: string;
    description: string | null;
    defaultValiditySeconds: number | null;
  }): Promise<PassDefinition> {
    if (
      [...this.definitions.values()].some(
        (d) => d.communityId === input.communityId && d.name === input.name
      )
    ) {
      throw new AppError(
        "CONFLICT",
        "A pass definition with this name already exists in the community."
      );
    }
    this.seq += 1;
    const now = new Date(Date.UTC(2026, 0, 1) + this.seq * 1000);
    const definition: PassDefinition = {
      id: `pass-def-${this.seq}`,
      communityId: input.communityId,
      name: input.name,
      description: input.description,
      state: "active",
      defaultValiditySeconds: input.defaultValiditySeconds,
      createdAt: now,
      updatedAt: now
    };
    this.definitions.set(definition.id, definition);
    return definition;
  }

  async findById(communityId: string, definitionId: string) {
    const d = this.definitions.get(definitionId);
    return d && d.communityId === communityId ? d : null;
  }

  async list(
    communityId: string,
    query: { cursor: AdminCursor | null; limit: number }
  ) {
    let items = [...this.definitions.values()]
      .filter((d) => d.communityId === communityId)
      .sort(
        (a, b) =>
          a.createdAt.getTime() - b.createdAt.getTime() ||
          a.id.localeCompare(b.id)
      );
    if (query.cursor) {
      items = items.filter(
        (d) =>
          d.createdAt.getTime() > query.cursor!.createdAt.getTime() ||
          (d.createdAt.getTime() === query.cursor!.createdAt.getTime() &&
            d.id > query.cursor!.id)
      );
    }
    const hasMore = items.length > query.limit;
    const page = hasMore ? items.slice(0, query.limit) : items;
    const last = page[page.length - 1];
    return {
      items: page,
      nextCursor:
        hasMore && last
          ? encodeCommunityCursor({
              createdAt: last.createdAt,
              id: last.id
            })
          : null
    };
  }

  async update(
    communityId: string,
    definitionId: string,
    patch: {
      name?: string;
      description?: string | null;
      state?: "active" | "inactive";
      defaultValiditySeconds?: number | null;
    }
  ) {
    const d = this.definitions.get(definitionId);
    if (!d || d.communityId !== communityId) return null;
    if (patch.name !== undefined) {
      const clash = [...this.definitions.values()].some(
        (o) =>
          o.communityId === communityId &&
          o.name === patch.name &&
          o.id !== definitionId
      );
      if (clash) {
        throw new AppError(
          "CONFLICT",
          "A pass definition with this name already exists in the community."
        );
      }
      d.name = patch.name;
    }
    if (patch.description !== undefined) d.description = patch.description;
    if (patch.state !== undefined) d.state = patch.state;
    if (patch.defaultValiditySeconds !== undefined) {
      d.defaultValiditySeconds = patch.defaultValiditySeconds;
    }
    d.updatedAt = new Date();
    return d;
  }
}

/**
 * In-memory PassRepository. Holder membership is resolved lazily from
 * the linked InMemoryMemberRepository; wallet scoping resolves through
 * the member's walletId.
 */
export class InMemoryPassRepository implements PassRepository {
  passes = new Map<string, Pass>();
  memberRepo: InMemoryMemberRepository | null = null;
  private seq = 0;

  linkMembers(members: InMemoryMemberRepository) {
    this.memberRepo = members;
  }

  private holderMembership(memberId: string, communityId: string) {
    const record = this.memberRepo?.records.get(memberId);
    if (!record || record.communityId !== communityId) return null;
    return record.membership;
  }

  private withHolder(pass: Pass): PassWithHolder {
    return {
      ...pass,
      holderMembership: this.holderMembership(pass.memberId, pass.communityId)
    };
  }

  private page(
    items: Pass[],
    query: { cursor: AdminCursor | null; limit: number }
  ): PassRecordPage {
    let sorted = [...items].sort(
      (a, b) =>
        a.createdAt.getTime() - b.createdAt.getTime() ||
        a.id.localeCompare(b.id)
    );
    if (query.cursor) {
      sorted = sorted.filter(
        (p) =>
          p.createdAt.getTime() > query.cursor!.createdAt.getTime() ||
          (p.createdAt.getTime() === query.cursor!.createdAt.getTime() &&
            p.id > query.cursor!.id)
      );
    }
    const hasMore = sorted.length > query.limit;
    const slice = hasMore ? sorted.slice(0, query.limit) : sorted;
    const last = slice[slice.length - 1];
    return {
      items: slice.map((p) => this.withHolder(p)),
      nextCursor:
        hasMore && last
          ? encodeCommunityCursor({
              createdAt: last.createdAt,
              id: last.id
            })
          : null
    };
  }

  async create(input: {
    communityId: string;
    passDefinitionId: string;
    memberId: string;
    issuedByMemberId: string;
    state: PassState;
    issuedAt: Date;
    validFrom: Date;
    expiresAt: Date | null;
    revokedAt: Date | null;
  }): Promise<Pass> {
    this.seq += 1;
    const now = new Date(Date.UTC(2026, 0, 1) + this.seq * 1000);
    const pass: Pass = {
      id: `pass-${this.seq}`,
      ...input,
      createdAt: now,
      updatedAt: now
    };
    this.passes.set(pass.id, pass);
    return pass;
  }

  async findById(communityId: string, passId: string) {
    const pass = this.passes.get(passId);
    if (!pass || pass.communityId !== communityId) return null;
    return this.withHolder(pass);
  }

  async list(
    communityId: string,
    query: {
      cursor: AdminCursor | null;
      limit: number;
      memberId?: string;
      passDefinitionId?: string;
      state?: PassState;
    }
  ): Promise<PassRecordPage> {
    const items = [...this.passes.values()].filter(
      (p) =>
        p.communityId === communityId &&
        (query.memberId === undefined || p.memberId === query.memberId) &&
        (query.passDefinitionId === undefined ||
          p.passDefinitionId === query.passDefinitionId) &&
        (query.state === undefined || p.state === query.state)
    );
    return this.page(items, query);
  }

  async listByWallet(
    walletId: string,
    query: { cursor: AdminCursor | null; limit: number }
  ): Promise<PassRecordPage> {
    const items = [...this.passes.values()].filter((p) => {
      const record = this.memberRepo?.records.get(p.memberId);
      return record?.walletId === walletId;
    });
    return this.page(items, query);
  }

  async findLiveDuplicate(
    communityId: string,
    memberId: string,
    passDefinitionId: string,
    now: Date
  ) {
    return (
      [...this.passes.values()].find(
        (p) =>
          p.communityId === communityId &&
          p.memberId === memberId &&
          p.passDefinitionId === passDefinitionId &&
          p.state !== "revoked" &&
          (p.expiresAt === null || p.expiresAt.getTime() > now.getTime())
      ) ?? null
    );
  }

  async updateState(
    communityId: string,
    passId: string,
    patch: { state: PassState; revokedAt?: Date | null }
  ) {
    const pass = this.passes.get(passId);
    if (!pass || pass.communityId !== communityId) return null;
    pass.state = patch.state;
    if (patch.revokedAt !== undefined) {
      pass.revokedAt = patch.revokedAt;
    }
    pass.updatedAt = new Date();
    return this.withHolder(pass);
  }
}

/**
 * Runs pass callbacks against in-memory repositories with the same
 * snapshot/rollback semantics as InlineAdministrationUnitOfWork.
 */
export class InlinePassUnitOfWork implements PassUnitOfWork {
  constructor(
    private readonly authorisation: AuthorisationRepository,
    private readonly members: MemberRepository,
    private readonly passDefinitions: PassDefinitionRepository,
    private readonly passes: PassRepository
  ) {}

  async run<T>(work: (scope: PassTransactionScope) => Promise<T>): Promise<T> {
    const snapshot = this.snapshot();
    try {
      return await work({
        authorisation: this.authorisation,
        members: this.members,
        passDefinitions: this.passDefinitions,
        passes: this.passes,
        lockCommunity: async () => {}
      });
    } catch (error) {
      this.restore(snapshot);
      throw error;
    }
  }

  private snapshot() {
    return {
      definitions:
        this.passDefinitions instanceof InMemoryPassDefinitionRepository
          ? structuredClone(this.passDefinitions.definitions)
          : null,
      passes:
        this.passes instanceof InMemoryPassRepository
          ? structuredClone(this.passes.passes)
          : null,
      authz:
        this.authorisation instanceof FakeAuthorisationRepository
          ? structuredClone(this.authorisation.contexts)
          : null
    };
  }

  private restore(snapshot: ReturnType<InlinePassUnitOfWork["snapshot"]>) {
    if (
      snapshot.definitions &&
      this.passDefinitions instanceof InMemoryPassDefinitionRepository
    ) {
      this.passDefinitions.definitions = snapshot.definitions;
    }
    if (snapshot.passes && this.passes instanceof InMemoryPassRepository) {
      this.passes.passes = snapshot.passes;
    }
    if (snapshot.authz && this.authorisation instanceof FakeAuthorisationRepository) {
      this.authorisation.contexts = snapshot.authz;
    }
  }
}
