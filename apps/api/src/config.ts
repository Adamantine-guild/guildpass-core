import { z } from "zod";
import { Keypair } from "@stellar/stellar-sdk";
import {
  STELLAR_PUBLIC_NETWORK_PASSPHRASE,
  STELLAR_TESTNET_PASSPHRASE
} from "@guildpass/stellar-network-config";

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
  REDIS_URL: z.string().url().optional(),

  // --- Authentication (SEP-10 wallet auth + JWT sessions) ---------------
  // The whole group is optional: when NO auth variable is set, the API runs
  // without authentication endpoints (health/ready only). When ANY auth
  // variable is set, the group must be complete and valid or startup fails
  // closed. Secrets are never logged or echoed in error messages.

  STELLAR_NETWORK: z.enum(["testnet", "public", "custom"]).optional(),
  STELLAR_NETWORK_PASSPHRASE: z.string().optional(),
  STELLAR_HOME_DOMAIN: z.string().optional(),
  STELLAR_WEB_AUTH_DOMAIN: z.string().optional(),
  STELLAR_AUTH_SECRET: z.string().optional(),
  AUTH_TOKEN_SECRET: z.string().optional(),
  AUTH_TOKEN_ISSUER: z.string().optional(),
  AUTH_TOKEN_AUDIENCE: z.string().optional(),
  AUTH_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().optional(),
  AUTH_CHALLENGE_TTL_SECONDS: z.coerce.number().int().positive().optional()
});

export interface AuthConfig {
  /** Canonical Stellar network identifier ("testnet" | "public" | "custom"). */
  network: "testnet" | "public" | "custom";
  /** Network passphrase; also the Wallet.network identity value. */
  networkPassphrase: string;
  homeDomain: string;
  webAuthDomain?: string;
  /** StrKey secret (S...) of the SEP-10 server account. Never logged. */
  serverSecret: string;
  /** Public G... address derived from serverSecret. */
  serverAddress: string;
  /** HMAC secret for session JWTs. Never logged. */
  tokenSecret: string;
  tokenIssuer: string;
  tokenAudience: string;
  tokenTtlSeconds: number;
  challengeTtlSeconds: number;
}

export type AppConfig = z.infer<typeof configSchema> & {
  auth: AuthConfig | null;
};

const AUTH_ENV_KEYS = [
  "STELLAR_NETWORK",
  "STELLAR_NETWORK_PASSPHRASE",
  "STELLAR_HOME_DOMAIN",
  "STELLAR_WEB_AUTH_DOMAIN",
  "STELLAR_AUTH_SECRET",
  "AUTH_TOKEN_SECRET",
  "AUTH_TOKEN_ISSUER",
  "AUTH_TOKEN_AUDIENCE",
  "AUTH_TOKEN_TTL_SECONDS",
  "AUTH_CHALLENGE_TTL_SECONDS"
] as const;

const KNOWN_PASSPHRASES: Record<string, "testnet" | "public"> = {
  [STELLAR_TESTNET_PASSPHRASE]: "testnet",
  [STELLAR_PUBLIC_NETWORK_PASSPHRASE]: "public"
};

const MAX_TOKEN_TTL_SECONDS = 3600;
const MAX_CHALLENGE_TTL_SECONDS = 900;
const MIN_TOKEN_SECRET_LENGTH = 32;
// ManageData key is `<homeDomain> auth` and must be <= 64 bytes.
const MAX_HOME_DOMAIN_LENGTH = 58;
const DOMAIN_PATTERN =
  /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

function fail(message: string): never {
  // Error messages must never include secret values.
  throw new Error(`Invalid authentication configuration: ${message}`);
}

function loadAuthConfig(env: NodeJS.ProcessEnv): AuthConfig | null {
  const present = AUTH_ENV_KEYS.filter((key) => {
    const value = env[key];
    return value !== undefined && value.trim() !== "";
  });
  if (present.length === 0) {
    return null;
  }

  const required = [
    "STELLAR_AUTH_SECRET",
    "STELLAR_HOME_DOMAIN",
    "AUTH_TOKEN_SECRET"
  ] as const;
  for (const key of required) {
    if (!present.includes(key)) {
      fail(`${key} is required when authentication is configured.`);
    }
  }

  // --- Stellar network -------------------------------------------------
  const passphrase = env.STELLAR_NETWORK_PASSPHRASE?.trim();
  let network: "testnet" | "public" | "custom";
  let networkPassphrase: string;

  if (passphrase) {
    const known = KNOWN_PASSPHRASES[passphrase];
    if (known) {
      if (env.STELLAR_NETWORK && env.STELLAR_NETWORK !== known) {
        fail("STELLAR_NETWORK conflicts with STELLAR_NETWORK_PASSPHRASE.");
      }
      network = known;
      networkPassphrase = passphrase;
    } else {
      if (env.STELLAR_NETWORK !== "custom") {
        fail(
          "An unrecognised STELLAR_NETWORK_PASSPHRASE requires STELLAR_NETWORK=custom."
        );
      }
      network = "custom";
      networkPassphrase = passphrase;
    }
  } else {
    const requested = env.STELLAR_NETWORK;
    if (requested !== undefined && !["testnet", "public", "custom"].includes(requested)) {
      fail("STELLAR_NETWORK must be testnet, public, or custom.");
    }
    if (requested === "custom") {
      fail("STELLAR_NETWORK=custom requires STELLAR_NETWORK_PASSPHRASE.");
    }
    network = (requested as "testnet" | "public" | undefined) ?? "testnet";
    networkPassphrase =
      network === "public"
        ? STELLAR_PUBLIC_NETWORK_PASSPHRASE
        : STELLAR_TESTNET_PASSPHRASE;
  }

  // --- Domains ---------------------------------------------------------
  const homeDomain = env.STELLAR_HOME_DOMAIN!.trim().toLowerCase();
  if (!DOMAIN_PATTERN.test(homeDomain)) {
    fail("STELLAR_HOME_DOMAIN must be a valid lowercase domain name.");
  }
  if (homeDomain.length > MAX_HOME_DOMAIN_LENGTH) {
    fail("STELLAR_HOME_DOMAIN is too long for the SEP-10 auth ManageData key.");
  }

  let webAuthDomain: string | undefined;
  if (env.STELLAR_WEB_AUTH_DOMAIN?.trim()) {
    webAuthDomain = env.STELLAR_WEB_AUTH_DOMAIN.trim().toLowerCase();
    if (!DOMAIN_PATTERN.test(webAuthDomain) || webAuthDomain.length > 64) {
      fail("STELLAR_WEB_AUTH_DOMAIN must be a valid domain of at most 64 characters.");
    }
  }

  // --- Server signing key ----------------------------------------------
  const serverSecret = env.STELLAR_AUTH_SECRET!;
  let serverAddress: string;
  try {
    serverAddress = Keypair.fromSecret(serverSecret).publicKey();
  } catch {
    fail("STELLAR_AUTH_SECRET must be a valid Stellar secret seed (S...).");
  }

  // --- Token settings ---------------------------------------------------
  const tokenSecret = env.AUTH_TOKEN_SECRET!;
  if (tokenSecret.length < MIN_TOKEN_SECRET_LENGTH) {
    fail(`AUTH_TOKEN_SECRET must be at least ${MIN_TOKEN_SECRET_LENGTH} characters.`);
  }

  const tokenTtlSeconds = env.AUTH_TOKEN_TTL_SECONDS
    ? Number(env.AUTH_TOKEN_TTL_SECONDS)
    : 900;
  if (
    !Number.isInteger(tokenTtlSeconds) ||
    tokenTtlSeconds <= 0 ||
    tokenTtlSeconds > MAX_TOKEN_TTL_SECONDS
  ) {
    fail(`AUTH_TOKEN_TTL_SECONDS must be an integer between 1 and ${MAX_TOKEN_TTL_SECONDS}.`);
  }

  const challengeTtlSeconds = env.AUTH_CHALLENGE_TTL_SECONDS
    ? Number(env.AUTH_CHALLENGE_TTL_SECONDS)
    : 900;
  if (
    !Number.isInteger(challengeTtlSeconds) ||
    challengeTtlSeconds <= 0 ||
    challengeTtlSeconds > MAX_CHALLENGE_TTL_SECONDS
  ) {
    fail(
      `AUTH_CHALLENGE_TTL_SECONDS must be an integer between 1 and ${MAX_CHALLENGE_TTL_SECONDS}.`
    );
  }

  return {
    network,
    networkPassphrase,
    homeDomain,
    webAuthDomain,
    serverSecret,
    serverAddress,
    tokenSecret,
    tokenIssuer: env.AUTH_TOKEN_ISSUER?.trim() || "guildpass-core",
    tokenAudience: env.AUTH_TOKEN_AUDIENCE?.trim() || "guildpass-core-api",
    tokenTtlSeconds,
    challengeTtlSeconds
  };
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env
): AppConfig {
  const parsed = configSchema.parse(env);
  return { ...parsed, auth: loadAuthConfig(env) };
}
