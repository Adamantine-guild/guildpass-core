import type { DatabaseClient } from "./client.js";

/**
 * Default upper bound for a single readiness probe. Kept short so load
 * balancers and orchestrators get a fast failure signal.
 */
export const READINESS_TIMEOUT_MS = 2_000;

/**
 * Checks PostgreSQL connectivity with a bounded execution time.
 * Returns `false` on any failure or timeout; never throws and never
 * exposes connection details to callers.
 */
export async function checkDatabaseReadiness(
  database: DatabaseClient,
  timeoutMs: number = READINESS_TIMEOUT_MS
): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;

  try {
    await Promise.race([
      database.$queryRaw`SELECT 1`,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("readiness probe timed out")),
          timeoutMs
        );
        // Do not keep the process alive solely for a probe timer.
        timer.unref?.();
      })
    ]);
    return true;
  } catch {
    return false;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}
