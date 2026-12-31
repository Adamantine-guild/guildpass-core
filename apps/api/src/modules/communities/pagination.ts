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
