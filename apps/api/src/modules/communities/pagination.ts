import { AppError } from "../../errors/app-error.js";
import type { CommunityCursor } from "./types.js";

/**
 * Deterministic keyset pagination for Community listing.
 *
 * Ordering is `(createdAt ASC, id ASC)`. The cursor is an opaque
 * base64url-encoded JSON position `{ c: <ISO timestamp>, i: <id> }`.
 * It is intentionally unsigned: cursors are not a security boundary —
 * they only describe a position in an ordered result set, and malformed
 * cursors are rejected during decoding. If cursors ever need tamper
 * evidence (e.g. to embed filters), the signed `cursor-codec` package
 * can replace this encoding without changing the repository contract.
 *
 * Behaviour under concurrent writes: the cursor is a position, not a
 * snapshot. Communities inserted *before* the cursor position will not
 * appear on later pages; communities inserted *after* it may appear.
 * Updates to `createdAt` do not occur (immutable), so ordering is stable
 * for existing rows.
 */

export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 100;

interface EncodedCursor {
  c: string;
  i: string;
}

export function encodeCommunityCursor(cursor: CommunityCursor): string {
  const payload: EncodedCursor = {
    c: cursor.createdAt.toISOString(),
    i: cursor.id
  };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

/** Returns `null` when the cursor is malformed. */
export function decodeCommunityCursor(cursor: string): CommunityCursor | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) {
    return null;
  }
  const { c, i } = parsed as Record<string, unknown>;
  if (typeof c !== "string" || typeof i !== "string" || i.length === 0) {
    return null;
  }
  const createdAt = new Date(c);
  if (Number.isNaN(createdAt.getTime())) {
    return null;
  }
  return { createdAt, id: i };
}

/**
 * Parses a public list query (`cursor`, `limit`) into repository input.
 * Shared by the internal CommunityService and the authorised public
 * listing so both enforce identical pagination rules.
 *
 * `limit` accepts a number or a decimal string because HTTP query
 * parameters always arrive as strings; anything else is rejected.
 */
export function parseCommunityListQuery(query: unknown): {
  cursor: CommunityCursor | null;
  limit: number;
} {
  if (typeof query !== "object" || query === null || Array.isArray(query)) {
    throw new AppError("VALIDATION_FAILED", "List query must be an object.");
  }
  const q = query as Record<string, unknown>;

  // Strict contract: unknown query parameters are rejected rather than
  // silently ignored (transport schemas may strip them before this
  // layer in some configurations — enforce here regardless).
  for (const key of Object.keys(q)) {
    if (key !== "cursor" && key !== "limit") {
      throw new AppError(
        "VALIDATION_FAILED",
        `Unsupported list parameter "${key}".`
      );
    }
  }

  let cursor: CommunityCursor | null = null;
  if (q.cursor !== undefined) {
    if (typeof q.cursor !== "string") {
      throw new AppError("VALIDATION_FAILED", "Pagination cursor must be a string.");
    }
    cursor = decodeCommunityCursor(q.cursor);
    if (!cursor) {
      throw new AppError("VALIDATION_FAILED", "Pagination cursor is malformed.");
    }
  }

  let limit = DEFAULT_PAGE_SIZE;
  if (q.limit !== undefined) {
    let candidate: unknown = q.limit;
    if (typeof candidate === "string" && /^[0-9]+$/.test(candidate)) {
      candidate = Number(candidate);
    }
    if (
      typeof candidate !== "number" ||
      !Number.isInteger(candidate) ||
      candidate < 1 ||
      candidate > MAX_PAGE_SIZE
    ) {
      throw new AppError(
        "VALIDATION_FAILED",
        `Page size must be an integer between 1 and ${MAX_PAGE_SIZE}.`
      );
    }
    limit = candidate;
  }

  return { cursor, limit };
}
