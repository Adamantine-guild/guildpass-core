import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Community } from "@guildpass/shared-types";
import { CommunityService } from "./community.service.js";
import type { CommunityRepository } from "./community.repository.js";
import { AppError } from "../../errors/app-error.js";
import {
  encodeCommunityCursor,
  decodeCommunityCursor
} from "./pagination.js";

/**
 * In-memory fake repository for deterministic unit tests.
 * This verifies service behaviour only — it is NOT evidence of
 * PostgreSQL behaviour (see the integration suite for that).
 */
class InMemoryCommunityRepository implements CommunityRepository {
  readonly rows: Community[] = [];
  private seq = 0;

  async create(input: { name: string; slug: string }): Promise<Community> {
    if (this.rows.some((r) => r.slug === input.slug)) {
      throw new AppError("CONFLICT", "A community with this slug already exists.");
    }
    const now = new Date(Date.UTC(2026, 0, 1) + this.seq * 1000);
    const row: Community = {
      id: `community-${++this.seq}`,
      name: input.name,
      slug: input.slug,
      createdAt: now,
      updatedAt: now
    };
    this.rows.push(row);
    return row;
  }

  async findById(id: string): Promise<Community | null> {
    return this.rows.find((r) => r.id === id) ?? null;
  }

  async findBySlug(slug: string): Promise<Community | null> {
    return this.rows.find((r) => r.slug === slug) ?? null;
  }

  async list(query: {
    cursor: { createdAt: Date; id: string } | null;
    limit: number;
  }) {
    const sorted = [...this.rows].sort(
      (a, b) =>
        a.createdAt.getTime() - b.createdAt.getTime() ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    );
    const after = query.cursor
      ? sorted.filter(
          (r) =>
            r.createdAt.getTime() > query.cursor!.createdAt.getTime() ||
            (r.createdAt.getTime() === query.cursor!.createdAt.getTime() &&
              r.id > query.cursor!.id)
        )
      : sorted;
    const items = after.slice(0, query.limit);
    const hasMore = after.length > query.limit;
    const last = items[items.length - 1];
    return {
      items,
      nextCursor:
        hasMore && last ? encodeCommunityCursor(last) : null
    };
  }

  async update(
    id: string,
    patch: { name?: string; slug?: string }
  ): Promise<Community | null> {
    const row = this.rows.find((r) => r.id === id);
    if (!row) return null;
    if (patch.slug && this.rows.some((r) => r.slug === patch.slug && r.id !== id)) {
      throw new AppError("CONFLICT", "A community with this slug already exists.");
    }
    if (patch.name !== undefined) row.name = patch.name;
    if (patch.slug !== undefined) row.slug = patch.slug;
    row.updatedAt = new Date();
    return row;
  }
}

function buildService() {
  const repo = new InMemoryCommunityRepository();
  return { repo, service: new CommunityService(repo) };
}

async function expectAppError(
  promise: Promise<unknown>,
  code: string,
  context = ""
): Promise<AppError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof AppError, `expected AppError, got ${error} (${context})`);
    assert.equal((error as AppError).code, code, context);
    return error as AppError;
  }
  assert.fail(`expected AppError(${code}) but promise resolved ${context}`);
}

describe("CommunityService — creation", () => {
  it("creates a community with valid input", async () => {
    const { service } = buildService();
    const community = await service.create({
      name: "  Adamantine Guild  ",
      slug: "adamantine-guild"
    });
    assert.equal(community.name, "Adamantine Guild");
    assert.equal(community.slug, "adamantine-guild");
    assert.ok(community.id.length > 0);
    assert.ok(community.createdAt instanceof Date);
    assert.ok(community.updatedAt instanceof Date);
  });

  it("rejects non-object input", async () => {
    const { service } = buildService();
    await expectAppError(service.create("nope"), "VALIDATION_FAILED");
    await expectAppError(service.create(null), "VALIDATION_FAILED");
    await expectAppError(service.create([1, 2]), "VALIDATION_FAILED");
  });

  it("rejects empty, whitespace-only and over-long names", async () => {
    const { service } = buildService();
    for (const name of ["", "   ", "x".repeat(101)]) {
      await expectAppError(
        service.create({ name, slug: "valid-slug" }),
        "VALIDATION_FAILED"
      );
    }
  });

  it("accepts unicode names within limits", async () => {
    const { service } = buildService();
    const community = await service.create({
      name: "Guilde des Âmes Élèves 🛡️",
      slug: "mes-primes"
    });
    assert.equal(community.name, "Guilde des Âmes Élèves 🛡️");
  });

  it("rejects names with control characters", async () => {
    const { service } = buildService();
    await expectAppError(
      service.create({ name: "bad\u0007name", slug: "valid-slug" }),
      "VALIDATION_FAILED"
    );
  });

  it("rejects invalid slugs", async () => {
    const { service } = buildService();
    const badSlugs = [
      "",
      "ab",
      "x".repeat(49),
      "Upper-Case",
      "-leading",
      "trailing-",
      "double--hyphen",
      "under_score",
      " spaces ",
      "emoji-🛡️"
    ];
    for (const slug of badSlugs) {
      await expectAppError(
        service.create({ name: "Valid Name", slug }),
        "VALIDATION_FAILED",
        `slug ${JSON.stringify(slug)}`
      );
    }
  });

  it("rejects unknown fields on create (e.g. id, createdAt)", async () => {
    const { service } = buildService();
    await expectAppError(
      service.create({ name: "N", slug: "ok-slug", id: "hacked" }),
      "VALIDATION_FAILED"
    );
    await expectAppError(
      service.create({ name: "N", slug: "ok-slug", createdAt: new Date() }),
      "VALIDATION_FAILED"
    );
  });

  it("requires both name and slug", async () => {
    const { service } = buildService();
    await expectAppError(service.create({ name: "Only Name" }), "VALIDATION_FAILED");
    await expectAppError(service.create({ slug: "only-slug" }), "VALIDATION_FAILED");
  });

  it("propagates slug conflicts as CONFLICT", async () => {
    const { service } = buildService();
    await service.create({ name: "First", slug: "same-slug" });
    await expectAppError(
      service.create({ name: "Second", slug: "same-slug" }),
      "CONFLICT"
    );
  });
});

describe("CommunityService — retrieval", () => {
  it("gets a community by id and by slug", async () => {
    const { service } = buildService();
    const created = await service.create({ name: "Guild", slug: "guild-one" });
    assert.equal((await service.getById(created.id)).slug, "guild-one");
    assert.equal((await service.getBySlug("guild-one")).id, created.id);
  });

  it("throws RESOURCE_NOT_FOUND for missing id and slug", async () => {
    const { service } = buildService();
    await expectAppError(service.getById("missing"), "RESOURCE_NOT_FOUND");
    await expectAppError(service.getBySlug("missing-slug"), "RESOURCE_NOT_FOUND");
  });

  it("rejects empty identifiers", async () => {
    const { service } = buildService();
    await expectAppError(service.getById(""), "VALIDATION_FAILED");
    await expectAppError(service.getBySlug("  "), "VALIDATION_FAILED");
  });
});

describe("CommunityService — listing", () => {
  it("returns an empty page for an empty repository", async () => {
    const { service } = buildService();
    const page = await service.list();
    assert.deepEqual(page.items, []);
    assert.equal(page.nextCursor, null);
  });

  it("applies the default page size and honours explicit limits", async () => {
    const { service } = buildService();
    for (let i = 0; i < 25; i++) {
      await service.create({ name: `C${i}`, slug: `comm-${String(i).padStart(2, "0")}` });
    }
    const first = await service.list();
    assert.equal(first.items.length, 20);
    assert.ok(first.nextCursor);

    const small = await service.list({ limit: 5 });
    assert.equal(small.items.length, 5);
    assert.ok(small.nextCursor);
  });

  it("rejects invalid pagination inputs", async () => {
    const { service } = buildService();
    for (const limit of [0, -1, 1.5, 101, "abc", "1.5", "", null]) {
      await expectAppError(service.list({ limit: limit as never }), "VALIDATION_FAILED");
    }
    await expectAppError(service.list("nope"), "VALIDATION_FAILED");
    await expectAppError(service.list({ cursor: 42 }), "VALIDATION_FAILED");
    await expectAppError(service.list({ cursor: "!!!not-a-cursor!!!" }), "VALIDATION_FAILED");
  });

  it("accepts decimal-string limits (HTTP query parameters arrive as strings)", async () => {
    const { service } = buildService();
    await service.create({ name: "A", slug: "str-limit-a" });
    const page = await service.list({ limit: "1" });
    assert.equal(page.items.length, 1);
  });

  it("paginates deterministically without duplicates or omissions", async () => {
    const { service } = buildService();
    const slugs: string[] = [];
    for (let i = 0; i < 7; i++) {
      const c = await service.create({ name: `P${i}`, slug: `page-${i}` });
      slugs.push(c.id);
    }
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await service.list({ limit: 3, ...(cursor ? { cursor } : {}) });
      seen.push(...page.items.map((i) => i.id));
      cursor = page.nextCursor ?? undefined;
      pages += 1;
      assert.ok(pages < 10, "pagination did not terminate");
    } while (cursor);
    assert.deepEqual([...seen].sort(), [...slugs].sort());
    assert.equal(new Set(seen).size, seen.length, "duplicate records across pages");
  });
});

describe("CommunityService — updates", () => {
  it("updates the name", async () => {
    const { service } = buildService();
    const c = await service.create({ name: "Old", slug: "update-me" });
    const updated = await service.update(c.id, { name: "New Name" });
    assert.equal(updated.name, "New Name");
    assert.equal(updated.slug, "update-me");
  });

  it("updates the slug", async () => {
    const { service } = buildService();
    const c = await service.create({ name: "Guild", slug: "old-slug" });
    const updated = await service.update(c.id, { slug: "new-slug" });
    assert.equal(updated.slug, "new-slug");
    assert.equal((await service.getBySlug("new-slug")).id, c.id);
  });

  it("rejects invalid update values", async () => {
    const { service } = buildService();
    const c = await service.create({ name: "Guild", slug: "upd-slug" });
    await expectAppError(service.update(c.id, { name: "" }), "VALIDATION_FAILED");
    await expectAppError(service.update(c.id, { slug: "BAD SLUG" }), "VALIDATION_FAILED");
  });

  it("rejects unsupported mutable fields including id and createdAt", async () => {
    const { service } = buildService();
    const c = await service.create({ name: "Guild", slug: "immut-slug" });
    await expectAppError(
      service.update(c.id, { name: "X", id: "other-id" }),
      "VALIDATION_FAILED"
    );
    await expectAppError(
      service.update(c.id, { createdAt: new Date(0) }),
      "VALIDATION_FAILED"
    );
  });

  it("rejects empty updates", async () => {
    const { service } = buildService();
    const c = await service.create({ name: "Guild", slug: "empty-upd" });
    await expectAppError(service.update(c.id, {}), "VALIDATION_FAILED");
  });

  it("throws RESOURCE_NOT_FOUND when updating a missing community", async () => {
    const { service } = buildService();
    await expectAppError(
      service.update("missing-id", { name: "X" }),
      "RESOURCE_NOT_FOUND"
    );
  });

  it("propagates slug conflicts on update", async () => {
    const { service } = buildService();
    await service.create({ name: "A", slug: "taken-slug" });
    const b = await service.create({ name: "B", slug: "free-slug" });
    await expectAppError(
      service.update(b.id, { slug: "taken-slug" }),
      "CONFLICT"
    );
  });
});

describe("pagination codec", () => {
  it("round-trips a cursor", () => {
    const cursor = { createdAt: new Date("2026-01-02T03:04:05.678Z"), id: "abc" };
    const encoded = encodeCommunityCursor(cursor);
    const decoded = decodeCommunityCursor(encoded);
    assert.ok(decoded);
    assert.equal(decoded!.id, "abc");
    assert.equal(decoded!.createdAt.toISOString(), cursor.createdAt.toISOString());
  });

  it("rejects malformed cursors", () => {
    for (const bad of ["", "!!!", "aGVsbG8", Buffer.from("{}").toString("base64url"), Buffer.from('{"c":"nope","i":"x"}').toString("base64url")]) {
      assert.equal(decodeCommunityCursor(bad), null, `cursor ${bad}`);
    }
  });
});
