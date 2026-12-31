import { z } from "zod";

const configSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),

  PORT: z.coerce
    .number()
    .int()
    .positive()
    .default(3000),

  DATABASE_URL: z.string().optional(),
  DIRECT_URL: z.string().optional(),

  /**
   * Reserved for future Redis-backed infrastructure (rate limiting,
   * distributed idempotency, caching). No Redis client exists yet; this is
   * parsed so the variable is recognised, not consumed.
   */
  REDIS_URL: z.string().url().optional()
});

export type AppConfig = z.infer<typeof configSchema>;

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env
): AppConfig {
  return configSchema.parse(env);
}
