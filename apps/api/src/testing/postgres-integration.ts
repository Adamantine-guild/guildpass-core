import { describe, it } from "node:test";

/**
 * Shared safety guard for PostgreSQL integration suites.
 *
 * Suites run only when DATABASE_URL_TEST points at a database whose
 * name contains "test" — a deliberate guard against accidentally
 * targeting a shared or production database. When running under CI
 * (GitHub Actions sets CI=true) a missing or unsafe configuration
 * FAILS the suite instead of silently skipping: mandatory PostgreSQL
 * verification can never be optional in CI.
 */
export const TEST_DATABASE_URL = process.env.DATABASE_URL_TEST;

const DB_NAME = TEST_DATABASE_URL
  ? new URL(TEST_DATABASE_URL).pathname.replace(/^\//, "")
  : "";

export const SAFE_INTEGRATION_DATABASE =
  !!TEST_DATABASE_URL && DB_NAME.toLowerCase().includes("test");

if (TEST_DATABASE_URL && !SAFE_INTEGRATION_DATABASE) {
  console.warn(
    `[integration] DATABASE_URL_TEST database "${DB_NAME}" does not contain "test"; suite skipped for safety.`
  );
} else if (!TEST_DATABASE_URL) {
  console.warn(
    "[integration] DATABASE_URL_TEST not set; PostgreSQL integration tests skipped."
  );
}

// CI enforcement: a missing/unsafe test database must fail loudly.
if (!SAFE_INTEGRATION_DATABASE && process.env.CI) {
  describe("PostgreSQL integration enforcement", () => {
    it("requires a safe DATABASE_URL_TEST in CI", () => {
      throw new Error(
        "DATABASE_URL_TEST is missing or unsafe; mandatory PostgreSQL integration tests cannot be skipped in CI."
      );
    });
  });
}

/** Returns `describe` when the database is safe, `describe.skip` otherwise. */
export function describePostgresIntegration(
  name: string,
  fn: () => void | Promise<void>
) {
  return SAFE_INTEGRATION_DATABASE ? describe(name, fn) : describe.skip(name, fn);
}
