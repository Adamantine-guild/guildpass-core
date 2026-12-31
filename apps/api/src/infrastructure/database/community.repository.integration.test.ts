import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PrismaClient } from "@prisma/client";
import { CommunityService } from "../../modules/communities/community.service.js";
import { PrismaCommunityRepository } from "./community.repository.js";
import { AppError } from "../../errors/app-error.js";

/**
 * PostgreSQL integration tests for the Community repository.
 *
 * These run against a REAL disposable database. They are skipped unless
 * DATABASE_URL_TEST is set — a skip is reported honestly and never counts
 * as a pass. CI provides a postgres service and sets this variable.
 *
 * Safety: the suite refuses to run unless the database name contains
 * "test", reducing the chance of pointing it at a shared/production DB.
 */

const TEST_DATABASE_URL = process.env.DATABASE_URL_TEST;
const DB_NAME = TEST_DATABASE_URL
  ? new URL(TEST_DATABASE_URL).pathname.replace(/^\//, "")
  : "";
const SAFE_TO_RUN =
  !!TEST_DATABASE_URL && DB_NAME.toLowerCase().includes("test");

const describeDb = SAFE_TO_RUN ? describe : describe.skip;

if (TEST_DATABASE_URL && !SAFE_TO_RUN) {
  console.warn(
    `[integration] DATABASE_URL_TEST database "${DB_NAME}" does not contain "test"; suite skipped for safety.`
  );
} else if (!TEST_DATABASE_URL) {
  console.warn(
    "[integration] DATABASE_URL_TEST not set; PostgreSQL integration tests skipped."
  );
}

const here = path.dirname(fileURLToPath(import.meta.url));
const apiRoot = path.resolve(here, "../../..");
const schemaPath = path.join(apiRoot, "prisma", "schema.prisma");

function applyMigrations() {
  execFileSync(
    "pnpm",
    ["exec", "prisma", "migrate", "deploy", "--schema", schemaPath],
    {
      cwd: apiRoot,
      env: {
        ...process.env,
        DATABASE_URL: TEST_DATABASE_URL,
        DIRECT_URL: TEST_DATABASE_URL
      },
      stdio: "pipe"
    }
  );
}

describeDb("Community repository — PostgreSQL integration", () => {
  let prisma: PrismaClient;
  let service: CommunityService;
  const slugPrefix = `it-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  let counter = 0;

  function uniqueSlug(base: string) {
    counter += 1;
    return `${slugPrefix}-${base}-${counter}`;
  }

  before(() => {
    applyMigrations();
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DATABASE_URL } } });
    service = new CommunityService(new PrismaCommunityRepository(prisma));
  });

  after(async () => {
    await prisma.community.deleteMany({
      where: { slug: { startsWith: slugPrefix } }
    });
    await prisma.$disconnect();
  });

  it("creates, retrieves by id and slug, and persists the record", async () => {
    const slug = uniqueSlug("basic");
    const created = await service.create({ name: "Integration Guild", slug });

    const byId = await service.getById(created.id);
    assert.equal(byId.slug, slug);
    assert.equal(byId.name, "Integration Guild");

    const bySlug = await service.getBySlug(slug);
    assert.equal(bySlug.id, created.id);

    // Raw Prisma read proves actual persistence, not just service cache.
    const row = await prisma.community.findUnique({ where: { slug } });
    assert.ok(row);
    assert.equal(row!.name, "Integration Guild");
  });

  it("returns RESOURCE_NOT_FOUND for missing communities", async () => {
    await assert.rejects(
      service.getById("does-not-exist"),
      (e: unknown) => e instanceof AppError && e.code === "RESOURCE_NOT_FOUND"
    );
    await assert.rejects(
      service.getBySlug("definitely-missing-slug"),
      (e: unknown) => e instanceof AppError && e.code === "RESOURCE_NOT_FOUND"
    );
  });

  it("enforces slug uniqueness at the database level", async () => {
    const slug = uniqueSlug("dup");
    await service.create({ name: "First", slug });
    await assert.rejects(
      service.create({ name: "Second", slug }),
      (e: unknown) => e instanceof AppError && e.code === "CONFLICT"
    );
  });

  it("allows only one of two concurrent creates with the same slug", async () => {
    const slug = uniqueSlug("race");
    const results = await Promise.allSettled([
      service.create({ name: "Race A", slug }),
      service.create({ name: "Race B", slug })
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    assert.equal(fulfilled.length, 1, "exactly one create must succeed");
    assert.equal(rejected.length, 1, "exactly one create must conflict");
    const reason = (rejected[0] as PromiseRejectedResult).reason;
    assert.ok(reason instanceof AppError);
    assert.equal(reason.code, "CONFLICT");

    const rows = await prisma.community.count({ where: { slug } });
    assert.equal(rows, 1);
  });

  it("updates persist and slug conflicts on update are rejected", async () => {
    const slugA = uniqueSlug("upd-a");
    const slugB = uniqueSlug("upd-b");
    const a = await service.create({ name: "A", slug: slugA });
    await service.create({ name: "B", slug: slugB });

    // slugB is taken → conflict, and the failed update must not persist.
    await assert.rejects(
      service.update(a.id, { slug: slugB }),
      (e: unknown) => e instanceof AppError && e.code === "CONFLICT"
    );
    const afterConflict = await prisma.community.findUnique({ where: { id: a.id } });
    assert.equal(afterConflict!.slug, slugA);

    const updated = await service.update(a.id, { name: "A Renamed" });
    assert.equal(updated.name, "A Renamed");

    const persisted = await prisma.community.findUnique({ where: { id: a.id } });
    assert.equal(persisted!.name, "A Renamed");
  });

  it("lists with deterministic bounded pagination across persisted rows", async () => {
    const base = uniqueSlug("page");
    for (let i = 0; i < 5; i++) {
      await service.create({ name: `Page ${i}`, slug: `${base}-${i}` });
    }

    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await service.list({
        limit: 2,
        ...(cursor ? { cursor } : {})
      });
      // Filter to this test's slugs — other suites' rows may interleave.
      seen.push(
        ...page.items.filter((c) => c.slug.startsWith(base)).map((c) => c.slug)
      );
      cursor = page.nextCursor ?? undefined;
      pages += 1;
      assert.ok(pages < 50, "pagination did not terminate");
    } while (cursor);

    assert.deepEqual(
      seen.sort(),
      [0, 1, 2, 3, 4].map((i) => `${base}-${i}`).sort()
    );
  });

  it("data survives disconnect and reconnect", async () => {
    const slug = uniqueSlug("reconnect");
    const created = await service.create({ name: "Persistent", slug });

    await prisma.$disconnect();

    const prisma2 = new PrismaClient({
      datasources: { db: { url: TEST_DATABASE_URL } }
    });
    try {
      const repo2 = new PrismaCommunityRepository(prisma2);
      const found = await repo2.findById(created.id);
      assert.ok(found);
      assert.equal(found!.slug, slug);
    } finally {
      await prisma2.$disconnect();
      // Rebind for subsequent tests/cleanup.
      prisma = new PrismaClient({
        datasources: { db: { url: TEST_DATABASE_URL } }
      });
      service = new CommunityService(new PrismaCommunityRepository(prisma));
    }
  });
});
