import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "../app.js";
import type { DatabaseClient } from "../infrastructure/database/client.js";

const healthyDatabase: DatabaseClient = {
  $queryRaw: async () => [{ "?column?": 1 }]
};

const failingDatabase: DatabaseClient = {
  $queryRaw: async () => {
    throw new Error("connect ECONNREFUSED postgres://user:secret@db.internal:5432/guildpass");
  }
};

const hangingDatabase: DatabaseClient = {
  // Never resolves; used to verify the readiness probe is time-bounded.
  $queryRaw: () => new Promise<unknown>(() => {})
};

describe("Operational endpoints", () => {
  it("GET /health returns 200 liveness even when the database is down", async () => {
    const app = buildApp({ database: failingDatabase });
    const response = await app.inject({ method: "GET", url: "/health" });
    assert.equal(response.statusCode, 200);
    const body = response.json();
    assert.equal(body.status, "ok");
    assert.equal(body.service, "guildpass-core-api");
    await app.close();
  });

  it("GET /ready returns 200 when PostgreSQL is reachable", async () => {
    const app = buildApp({ database: healthyDatabase });
    const response = await app.inject({ method: "GET", url: "/ready" });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().status, "ready");
    await app.close();
  });

  it("GET /ready returns 503 without leaking internals when PostgreSQL is down", async () => {
    const app = buildApp({ database: failingDatabase });
    const response = await app.inject({ method: "GET", url: "/ready" });
    assert.equal(response.statusCode, 503);
    const body = response.json();
    assert.equal(body.error.code, "SERVICE_UNAVAILABLE");
    assert.ok(!response.body.includes("ECONNREFUSED"));
    assert.ok(!response.body.includes("secret"));
    assert.ok(!response.body.includes("postgres://"));
    await app.close();
  });

  it("coalesces concurrent readiness probes into a single database check", async () => {
    let queries = 0;
    const countingHangingDatabase: DatabaseClient = {
      $queryRaw: () => {
        queries += 1;
        return new Promise<unknown>(() => {});
      }
    };
    const app = buildApp({ database: countingHangingDatabase, readinessTimeoutMs: 50 });
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => app.inject({ method: "GET", url: "/ready" }))
    );
    for (const res of responses) {
      assert.equal(res.statusCode, 503);
    }
    assert.equal(queries, 1, "concurrent probes must share one in-flight check");
    await app.close();
  });

  it("GET /ready is bounded by the configured timeout", async () => {
    const app = buildApp({ database: hangingDatabase, readinessTimeoutMs: 50 });
    const started = Date.now();
    const response = await app.inject({ method: "GET", url: "/ready" });
    const elapsed = Date.now() - started;
    assert.equal(response.statusCode, 503);
    assert.ok(elapsed < 5_000, `probe took too long: ${elapsed}ms`);
    await app.close();
  });
});
