import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  PINO_REDACT_PATHS,
  REDACTED,
  redactLogObject,
  redactString,
  redactValue
} from "./redact.js";
import { buildApp } from "../app.js";
import type { DatabaseClient } from "../infrastructure/database/client.js";

const healthyDatabase: DatabaseClient = {
  $queryRaw: async () => [{ "?column?": 1 }]
};

describe("redactString", () => {
  it("redacts database connection strings with passwords", () => {
    const out = redactString(
      'connect failed: postgresql://user:s3cr3tP@ss@ep-abc.neon.tech/db?sslmode=require'
    );
    assert.ok(!out.includes("s3cr3tP@ss"), out);
    assert.ok(!out.includes("neon.tech"), out);
    assert.ok(out.includes(REDACTED));
    assert.ok(out.includes("connect failed"));
  });

  it("redacts bearer tokens and JWTs", () => {
    const jwt =
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJVadQssw5c";
    const out = redactString(`auth failed for Bearer ${jwt}`);
    assert.ok(!out.includes(jwt), out);
    assert.ok(out.includes(REDACTED));
    // Bare JWT without Bearer prefix is also caught.
    const bare = redactString(`token=${jwt} rejected`);
    assert.ok(!bare.includes(jwt), bare);
  });

  it("redacts Stellar secret seeds but not public keys", () => {
    const seed = "S" + "A".repeat(55);
    const pub = "G" + "A".repeat(55);
    const out = redactString(`seed=${seed} pub=${pub}`);
    assert.ok(!out.includes(seed), out);
    assert.ok(out.includes(pub), "public addresses are not secrets");
    assert.ok(out.includes("seed=" + REDACTED));
  });

  it("redacts key=value secrets while keeping the key name", () => {
    const out = redactString(
      "config password=hunter2 token=abc123 secret: shh api_key=k-9 ok=1"
    );
    assert.ok(out.includes("password=" + REDACTED), out);
    assert.ok(out.includes("token=" + REDACTED), out);
    assert.ok(out.includes("secret: " + REDACTED), out);
    assert.ok(out.includes("api_key=" + REDACTED), out);
    assert.ok(out.includes("ok=1"), "non-sensitive pairs survive");
    assert.ok(!out.includes("hunter2"));
  });

  it("leaves ordinary diagnostic text untouched", () => {
    const msg =
      "PrismaClientKnownRequestError P2002: Unique constraint failed on member";
    assert.equal(redactString(msg), msg);
  });
});

describe("redactValue / redactLogObject", () => {
  it("redacts sensitive keys at any depth", () => {
    const out = redactValue({
      level: 50,
      err: {
        type: "Error",
        message: "failed password=hunter2",
        stack: "Error: x\n    at f (postgres://u:p@h/db)"
      },
      req: {
        headers: {
          authorization: "Bearer abc.def.ghi",
          "x-custom": "fine"
        }
      },
      nested: [{ token: "t-1", keep: "v" }]
    }) as Record<string, any>;

    assert.equal(out.err.message, `failed password=${REDACTED}`);
    assert.ok(!out.err.stack.includes("postgres://u:p@h"));
    assert.equal(out.req.headers.authorization, REDACTED);
    assert.equal(out.req.headers["x-custom"], "fine");
    assert.equal(out.nested[0].token, REDACTED);
    assert.equal(out.nested[0].keep, "v");
    assert.equal(out.level, 50);
  });

  it("covers the configured pino redact paths", () => {
    for (const path of PINO_REDACT_PATHS) {
      assert.ok(path.length > 0);
    }
    assert.ok(PINO_REDACT_PATHS.includes("req.headers.authorization"));
  });
});

describe("application log redaction", () => {
  it("never writes secrets to the server log stream", async () => {
    const chunks: string[] = [];
    const stream = { write: (c: string) => void chunks.push(c) };
    const app = buildApp({
      database: healthyDatabase,
      logStream: stream
    });
    // Simulate an unexpected failure embedding credentials.
    app.get("/__boom", () => {
      throw new Error(
        "upstream failed: password=hunter2 " +
          "postgresql://u:p%40ss@db.internal/app " +
          "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
      );
    });
    await app.ready();

    const res = await app.inject({ method: "GET", url: "/__boom" });
    assert.equal(res.statusCode, 500);
    // HTTP response must stay generic.
    assert.equal(res.json().error.code, "INTERNAL_ERROR");
    assert.ok(!res.body.includes("hunter2"));

    const logs = chunks.join("");
    assert.ok(logs.length > 0, "expected log output");
    assert.ok(!logs.includes("hunter2"), logs);
    assert.ok(!logs.includes("db.internal"), logs);
    assert.ok(!logs.includes("eyJhbGciOiJIUzI1NiJ9"), logs);
    assert.ok(logs.includes(REDACTED));
    await app.close();
  });
});
