import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Applies pending Prisma migrations against DATABASE_URL_TEST.
 *
 * Integration suites run `migrate deploy` concurrently (one per test
 * file), which serializes on Postgres's migration advisory lock. Remote
 * databases (e.g. Neon) can exceed Prisma's default 10s lock timeout,
 * so retries with backoff are used. Idempotent: `migrate deploy` is a
 * no-op once migrations are applied.
 */
export function applyTestMigrations(): void {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const apiRoot = path.resolve(here, "../..");
  const schemaPath = path.join(apiRoot, "prisma", "schema.prisma");
  const databaseUrl = process.env.DATABASE_URL_TEST;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL_TEST is required to apply test migrations.");
  }

  const maxAttempts = 10;
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      execFileSync(
        "pnpm",
        ["exec", "prisma", "migrate", "deploy", "--schema", schemaPath],
        {
          cwd: apiRoot,
          env: {
            ...process.env,
            DATABASE_URL: databaseUrl,
            DIRECT_URL: databaseUrl
          },
          stdio: "pipe"
        }
      );
      return;
    } catch (error) {
      lastError = error;
      if (attempt < maxAttempts) {
        // Advisory-lock contention resolves once the sibling suite's
        // migrate deploy finishes; wait and retry. Backoff grows so a
        // deeply queued remote database (e.g. Neon under parallel
        // suite load) is tolerated.
        execFileSync("sleep", [String(Math.min(3 * attempt, 15))]);
      }
    }
  }
  throw lastError;
}
