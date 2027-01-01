import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "../app.js";
import { AppError } from "./app-error.js";
import type { DatabaseClient } from "../infrastructure/database/client.js";

const healthyDatabase: DatabaseClient = {
  $queryRaw: async () => [{ "?column?": 1 }]
};

function buildTestApp() {
  const app = buildApp({ database: healthyDatabase });

  // Test-only routes used to exercise the error contract. These are not
  // product endpoints; they exist solely inside this test file.
  app.get("/test/validation", async () => {
    throw new AppError("VALIDATION_FAILED", "The supplied value is invalid.");
  });
  app.get("/test/not-found", async () => {
    throw new AppError("RESOURCE_NOT_FOUND", "The member does not exist.");
  });
  app.get("/test/conflict", async () => {
    throw new AppError("CONFLICT", "A member with this wallet already exists.");
  });
  app.get("/test/unauthenticated", async () => {
    throw new AppError("AUTHENTICATION_REQUIRED", "Authentication is required.");
  });
  app.get("/test/forbidden", async () => {
    throw new AppError("PERMISSION_DENIED", "You do not have permission.");
  });
  app.get("/test/unavailable", async () => {
    throw new AppError("SERVICE_UNAVAILABLE", "A dependency is unavailable.");
  });
  app.get("/test/internal", async () => {
    throw new AppError("INTERNAL_ERROR", "A safe internal error message.");
  });
  app.get("/test/boom", async () => {
    throw new Error("database password is hunter2 at postgres://user:secret@host/db");
  });
  app.post("/test/validated", {
    schema: {
      body: {
        type: "object",
        required: ["name"],
        properties: { name: { type: "string" } }
      }
    }
  }, async () => ({ ok: true }));

  return app;
}

describe("Application error contract", () => {
  it("maps each AppError code to its HTTP status and stable body", async () => {
    const app = buildTestApp();
    const cases: Array<{ path: string; status: number; code: string }> = [
      { path: "/test/validation", status: 400, code: "VALIDATION_FAILED" },
      { path: "/test/not-found", status: 404, code: "RESOURCE_NOT_FOUND" },
      { path: "/test/conflict", status: 409, code: "CONFLICT" },
      { path: "/test/unauthenticated", status: 401, code: "AUTHENTICATION_REQUIRED" },
      { path: "/test/forbidden", status: 403, code: "PERMISSION_DENIED" },
      { path: "/test/unavailable", status: 503, code: "SERVICE_UNAVAILABLE" },
      { path: "/test/internal", status: 500, code: "INTERNAL_ERROR" }
    ];

    for (const { path, status, code } of cases) {
      const response = await app.inject({ method: "GET", url: path });
      assert.equal(response.statusCode, status, `${path} status`);
      const body = response.json();
      assert.equal(body.error.code, code, `${path} code`);
      assert.equal(typeof body.error.message, "string");
      assert.ok(body.error.message.length > 0);
      assert.equal(body.stack, undefined);
    }
    await app.close();
  });

  it("returns a consistent error shape for unknown routes", async () => {
    const app = buildTestApp();
    const response = await app.inject({ method: "GET", url: "/does-not-exist" });
    assert.equal(response.statusCode, 404);
    const body = response.json();
    assert.equal(body.error.code, "RESOURCE_NOT_FOUND");
    assert.equal(typeof body.error.message, "string");
    await app.close();
  });

  it("does not leak internals for unexpected exceptions", async () => {
    const app = buildTestApp();
    const response = await app.inject({ method: "GET", url: "/test/boom" });
    assert.equal(response.statusCode, 500);
    const body = response.json();
    assert.equal(body.error.code, "INTERNAL_ERROR");
    assert.equal(body.error.message, "An unexpected error occurred.");
    const raw = response.body;
    assert.ok(!raw.includes("hunter2"), "must not leak secrets");
    assert.ok(!raw.includes("postgres://"), "must not leak connection strings");
    assert.ok(!raw.includes("at "), "must not leak stack frames");
    await app.close();
  });

  it("maps Fastify request-validation failures to a client error", async () => {
    const app = buildTestApp();
    const response = await app.inject({
      method: "POST",
      url: "/test/validated",
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({ wrong: "field" })
    });
    assert.equal(response.statusCode, 400);
    const body = response.json();
    assert.equal(body.error.code, "VALIDATION_FAILED");
    await app.close();
  });

  it("maps malformed JSON bodies to a client error without internals", async () => {
    const app = buildTestApp();
    const response = await app.inject({
      method: "POST",
      url: "/test/validated",
      headers: { "content-type": "application/json" },
      payload: "{not valid json"
    });
    assert.equal(response.statusCode, 400);
    const body = response.json();
    assert.equal(body.error.code, "VALIDATION_FAILED");
    assert.ok(!response.body.includes("SyntaxError"));
    await app.close();
  });

  it("preserves the client-provided correlation ID in error responses", async () => {
    const app = buildTestApp();
    const response = await app.inject({
      method: "GET",
      url: "/test/not-found",
      headers: { "x-correlation-id": "corr-error-123" }
    });
    assert.equal(response.statusCode, 404);
    const body = response.json();
    assert.equal(body.error.correlationId, "corr-error-123");
    assert.equal(response.headers["x-correlation-id"], "corr-error-123");
    await app.close();
  });

  it("generates a correlation ID when the client does not provide one", async () => {
    const app = buildTestApp();
    const response = await app.inject({ method: "GET", url: "/test/boom" });
    const body = response.json();
    assert.equal(typeof body.error.correlationId, "string");
    assert.ok(body.error.correlationId.length > 0);
    await app.close();
  });
});
