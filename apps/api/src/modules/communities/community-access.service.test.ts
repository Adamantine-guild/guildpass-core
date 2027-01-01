import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Community } from "@guildpass/shared-types";
import { CommunityAccessService } from "./community-access.service.js";
import { CommunityService } from "./community.service.js";
import type { CommunityRepository } from "./community.repository.js";
import type { AccessibleCommunityRepository } from "./community-access.repository.js";
import type {
  CommunityTransactionScope,
  CommunityUnitOfWork
} from "./community-unit-of-work.js";
import type {
  AuthorisationRepository,
  CommunityAccessContext
} from "../authorisation/authorisation.repository.js";
import { AuthorisationService } from "../authorisation/authorisation.service.js";
import { AppError } from "../../errors/app-error.js";
import type { AuthenticatedPrincipal } from "../auth/types.js";

const PRINCIPAL: AuthenticatedPrincipal = {
  walletId: "wallet-1",
  accountAddress: "GWALLET1",
  network: "testnet-passphrase",
  sessionId: "sess-1"
};

function community(id: string, slug = id): Community {
  const now = new Date(Date.UTC(2026, 0, 1));
  return { id, name: `Name ${id}`, slug, createdAt: now, updatedAt: now };
}

class InMemoryCommunityRepository implements CommunityRepository {
  rows = new Map<string, Community>();
  async create(input: { name: string; slug: string }): Promise<Community> {
    const row = community(`c-${this.rows.size + 1}`, input.slug);
    this.rows.set(row.id, { ...row, name: input.name, slug: input.slug });
    return this.rows.get(row.id)!;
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
      [...this.rows.values()].some(
        (r) => r.slug === patch.slug && r.id !== id
      )
    ) {
      throw new AppError("CONFLICT", "A community with this slug already exists.");
    }
    const updated = { ...row, ...patch };
    this.rows.set(id, updated);
    return updated;
  }
}

class FakeAccessContextRepository implements AuthorisationRepository {
  /** key `${communityId}:${walletId}` → context */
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

function activeContext(permissions: string[]): CommunityAccessContext {
  return {
    communityExists: true,
    member: {
      memberId: "m-1",
      permissions,
      membership: { state: "active", expiresAt: null }
    }
  };
}

class FakeAccessibleRepository implements AccessibleCommunityRepository {
  calls: Array<Parameters<AccessibleCommunityRepository["listAccessible"]>[0]> = [];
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

/** Runs the work against the SAME fake repositories — no real tx. */
class InlineUnitOfWork implements CommunityUnitOfWork {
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

interface Fixture {
  service: CommunityAccessService;
  authzRepo: FakeAccessContextRepository;
  communityRepo: InMemoryCommunityRepository;
  accessibleRepo: FakeAccessibleRepository;
}

function makeService(): Fixture {
  const authzRepo = new FakeAccessContextRepository();
  const communityRepo = new InMemoryCommunityRepository();
  const accessibleRepo = new FakeAccessibleRepository();
  const authorisation = new AuthorisationService(authzRepo);
  const service = new CommunityAccessService(
    authorisation,
    new CommunityService(communityRepo),
    accessibleRepo,
    new InlineUnitOfWork(authzRepo, communityRepo)
  );
  return { service, authzRepo, communityRepo, accessibleRepo };
}

describe("CommunityAccessService.list", () => {
  it("delegates authorised listing with wallet, permission and pagination", async () => {
    const { service, accessibleRepo } = makeService();
    accessibleRepo.page = { items: [community("c-1")], nextCursor: "cur-1" };

    const page = await service.list(PRINCIPAL, { limit: "2" });

    assert.equal(page.items.length, 1);
    assert.equal(page.nextCursor, "cur-1");
    assert.equal(accessibleRepo.calls.length, 1);
    const call = accessibleRepo.calls[0];
    assert.equal(call.walletId, PRINCIPAL.walletId);
    assert.equal(call.permission, "community:read");
    assert.equal(call.limit, 2);
    assert.equal(call.cursor, null);
  });

  it("rejects malformed cursors and out-of-range limits", async () => {
    const { service } = makeService();
    for (const query of [
      { cursor: "!!!not-base64!!!" },
      { limit: "0" },
      { limit: "101" },
      { limit: "abc" },
      { limit: "1.5" }
    ]) {
      await assert.rejects(service.list(PRINCIPAL, query), AppError);
    }
  });
});

describe("CommunityAccessService.getById", () => {
  it("returns the community for an authorised reader", async () => {
    const { service, authzRepo, communityRepo } = makeService();
    communityRepo.rows.set("c-1", community("c-1"));
    authzRepo.set("c-1", PRINCIPAL.walletId, activeContext(["community:read"]));

    const result = await service.getById(PRINCIPAL, "c-1");
    assert.equal(result.id, "c-1");
  });

  it("conceals nonexistent and inaccessible communities identically", async () => {
    const { service, authzRepo, communityRepo } = makeService();
    communityRepo.rows.set("c-secret", community("c-secret"));
    // Member exists but lacks community:read.
    authzRepo.set(
      "c-secret",
      PRINCIPAL.walletId,
      activeContext(["members:read"])
    );
    // c-missing has no context at all → communityExists false.

    for (const id of ["c-secret", "c-missing"]) {
      await assert.rejects(
        service.getById(PRINCIPAL, id),
        (error: unknown) =>
          error instanceof AppError &&
          error.code === "RESOURCE_NOT_FOUND" &&
          error.message === "Community not found."
      );
    }
  });

  it("denies suspended and expired memberships via the shared decision path", async () => {
    const { service, authzRepo, communityRepo } = makeService();
    communityRepo.rows.set("c-1", community("c-1"));
    authzRepo.set("c-1", PRINCIPAL.walletId, {
      communityExists: true,
      member: {
        memberId: "m-1",
        permissions: ["community:read"],
        membership: { state: "suspended", expiresAt: null }
      }
    });
    await assert.rejects(service.getById(PRINCIPAL, "c-1"), AppError);
  });
});

describe("CommunityAccessService.update", () => {
  it("updates an authorised community inside the transaction scope", async () => {
    const { service, authzRepo, communityRepo } = makeService();
    communityRepo.rows.set("c-1", community("c-1"));
    authzRepo.set(
      "c-1",
      PRINCIPAL.walletId,
      activeContext(["community:update"])
    );

    const updated = await service.update(PRINCIPAL, "c-1", {
      name: "Renamed"
    });
    assert.equal(updated.name, "Renamed");
  });

  it("conceals update attempts without community:update", async () => {
    const { service, authzRepo, communityRepo } = makeService();
    communityRepo.rows.set("c-1", community("c-1"));
    authzRepo.set("c-1", PRINCIPAL.walletId, activeContext(["community:read"]));

    await assert.rejects(
      service.update(PRINCIPAL, "c-1", { name: "Nope" }),
      (error: unknown) =>
        error instanceof AppError && error.code === "RESOURCE_NOT_FOUND"
    );
    // Record untouched.
    assert.equal(communityRepo.rows.get("c-1")?.name, "Name c-1");
  });

  it("rejects invalid patches before opening the transaction", async () => {
    const { service } = makeService();
    for (const body of [
      {},
      { id: "hacked" },
      { createdAt: "2020-01-01" },
      { ownerWalletId: "w-2" },
      { name: "" },
      "not-an-object"
    ]) {
      await assert.rejects(
        service.update(PRINCIPAL, "c-1", body),
        AppError
      );
    }
  });

  it("propagates slug conflicts as CONFLICT", async () => {
    const { service, authzRepo, communityRepo } = makeService();
    communityRepo.rows.set("c-1", community("c-1", "slug-one"));
    communityRepo.rows.set("c-2", community("c-2", "slug-two"));
    authzRepo.set(
      "c-1",
      PRINCIPAL.walletId,
      activeContext(["community:update"])
    );

    await assert.rejects(
      service.update(PRINCIPAL, "c-1", { slug: "slug-two" }),
      (error: unknown) =>
        error instanceof AppError && error.code === "CONFLICT"
    );
  });
});
