/**
 * Log sanitisation for GuildPass Core.
 *
 * Server logs must never contain credentials or bearer material even
 * when an unexpected exception embeds them in its message or stack
 * (e.g. a database error echoing a connection string, or a failed
 * request carrying a JWT). Two layers are applied:
 *
 * 1. `redactLogObject` — deep-walks every logged object and rewrites
 *    sensitive KEYS and credential-shaped STRINGS.
 * 2. pino `redact.paths` — drops whole header/field values before
 *    they reach the formatter (defence in depth for request logs).
 *
 * HTTP responses are unaffected: the error handler already returns
 * generic messages; this module only sanitises server-side output.
 */

export const REDACTED = "[REDACTED]";

/** Object keys whose values are always replaced wholesale. */
const SENSITIVE_KEYS = new Set([
  "password",
  "passwd",
  "secret",
  "token",
  "accesstoken",
  "refreshtoken",
  "apikey",
  "privatekey",
  "seed",
  "mnemonic",
  "authorization",
  "cookie",
  "setcookie",
  "connectionstring",
  "databaseurl"
]);

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEYS.has(key.toLowerCase().replace(/[-_]/g, ""));
}

/**
 * Credential-shaped substrings scrubbed from arbitrary strings:
 * - Postgres/other DSN URLs with embedded passwords
 * - `Bearer <token>` and `key=value` secret assignments
 * - JWTs (three base64url segments)
 * - Stellar secret seeds (S + 55 base32 chars)
 */
const SECRET_PATTERNS: readonly RegExp[] = [
  /(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^\s"']+/gi,
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\bS[A-Z2-7]{55}\b/g,
  /\b(password|passwd|secret|token|api[_-]?key|private[_-]?key|seed|mnemonic)(\s*(?:is|=|:)\s*)[^\s&,;"']+/gi
];

export function redactString(input: string): string {
  let out = input;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (match, ...args) => {
      // For key=value matches keep the key name, redact the value.
      const groups = args.slice(0, -2) as unknown[];
      const key = groups[0];
      const sep = groups[1];
      if (typeof key === "string" && typeof sep === "string") {
        return `${key}${sep}${REDACTED}`;
      }
      return REDACTED;
    });
  }
  return out;
}

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Deep redaction for arbitrary logged values (objects, arrays, strings). */
export function redactValue(value: unknown): unknown {
  if (typeof value === "string") {
    return redactString(value);
  }
  if (Array.isArray(value)) {
    return value.map(redactValue);
  }
  if (value !== null && typeof value === "object") {
    // Non-plain objects (Error, Fastify req/res, class instances) are
    // left untouched: pino property serializers handle them, and our
    // custom `err` serializer applies redaction after serialisation.
    if (!isPlainObject(value)) {
      return value;
    }
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = isSensitiveKey(key) ? REDACTED : redactValue(entry);
    }
    return out;
  }
  return value;
}

export interface SerializedErrorForLog {
  type: string;
  message: string;
  stack: string;
  [key: string]: unknown;
}

/**
 * pino `serializers.err` replacement: produces the standard error
 * shape, then sanitises it — an exception whose message or stack
 * embeds a credential can never reach the log stream intact.
 */
export function serializeErrorForLog(err: unknown): SerializedErrorForLog {
  if (!(err instanceof Error)) {
    const redacted = redactValue(err);
    return {
      type: "Error",
      message: typeof redacted === "string" ? redacted : String(redacted),
      stack: ""
    };
  }
  const serialized: Record<string, unknown> = {
    type: err.constructor.name,
    message: err.message,
    stack: err.stack ?? ""
  };
  for (const [key, entry] of Object.entries(err)) {
    serialized[key] = entry;
  }
  return redactValue(serialized) as SerializedErrorForLog;
}

/**
 * pino `formatters.log` hook: sanitises the whole log object on every
 * write, including `err` serialisations whose message/stack may embed
 * credentials.
 */
export function redactLogObject(obj: Record<string, unknown>): Record<string, unknown> {
  return redactValue(obj) as Record<string, unknown>;
}

/**
 * pino `redact.paths` for request/response fields that must never be
 * logged at all (headers carrying bearer material or cookies).
 */
export const PINO_REDACT_PATHS: readonly string[] = [
  "req.headers.authorization",
  "req.headers.cookie",
  "req.headers.set-cookie",
  "req.headers['x-api-key']",
  "res.headers['set-cookie']",
  "*.password",
  "*.secret",
  "*.token",
  "*.apiKey",
  "*.privateKey"
];
