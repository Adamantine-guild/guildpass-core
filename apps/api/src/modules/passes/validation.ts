import { AppError } from "../../errors/app-error.js";
import { isPassDefinitionState, isPassState } from "./lifecycle.js";
import type { AdminCursor } from "../administration/types.js";
import { decodeCommunityCursor } from "../communities/pagination.js";
import type { PassDefinitionState, PassState } from "./types.js";

/**
 * Deterministic input validation for the Pass lifecycle.
 * Every parser accepts `unknown`, rejects unknown keys and throws
 * `AppError(VALIDATION_FAILED)` — never silently coerces or strips.
 */

const PASS_NAME_MAX = 120;
const PASS_DESCRIPTION_MAX = 500;
/** Default validity duration bounds: 1 minute .. 10 years. */
export const DEFAULT_VALIDITY_MIN_SECONDS = 60;
export const DEFAULT_VALIDITY_MAX_SECONDS = 315_360_000;
const MAX_ID_LENGTH = 128;

function fail(message: string): never {
  throw new AppError("VALIDATION_FAILED", message);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rejectUnknownKeys(
  input: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  context: string
): void {
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      fail(`${context} does not support the field "${key}".`);
    }
  }
}

function requireId(value: unknown, field: string): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > MAX_ID_LENGTH
  ) {
    fail(`${field} must be a non-empty string.`);
  }
  return value.trim();
}

function validateName(raw: unknown): string {
  if (typeof raw !== "string") {
    fail("Pass definition name must be a string.");
  }
  const name = raw.trim();
  if (name.length === 0 || name.length > PASS_NAME_MAX) {
    fail(`Pass definition name must be between 1 and ${PASS_NAME_MAX} characters.`);
  }
  return name;
}

function validateDescription(raw: unknown): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (typeof raw !== "string") {
    fail("Pass definition description must be a string or null.");
  }
  const description = raw.trim();
  if (description.length > PASS_DESCRIPTION_MAX) {
    fail(`Pass definition description must be at most ${PASS_DESCRIPTION_MAX} characters.`);
  }
  return description.length === 0 ? null : description;
}

/**
 * `null` clears the default; a number must be an integer within the
 * supported duration bounds. JS-safe: seconds * 1000 stays far below
 * Number.MAX_SAFE_INTEGER at the maximum bound.
 */
function validateDefaultValiditySeconds(raw: unknown): number | null {
  if (raw === null) {
    return null;
  }
  if (
    typeof raw !== "number" ||
    !Number.isInteger(raw) ||
    raw < DEFAULT_VALIDITY_MIN_SECONDS ||
    raw > DEFAULT_VALIDITY_MAX_SECONDS
  ) {
    fail(
      `defaultValiditySeconds must be an integer between ${DEFAULT_VALIDITY_MIN_SECONDS} and ${DEFAULT_VALIDITY_MAX_SECONDS}, or null.`
    );
  }
  return raw;
}

function parseTimestamp(raw: unknown, field: string): Date {
  if (typeof raw !== "string") {
    fail(`${field} must be an ISO 8601 timestamp string.`);
  }
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    fail(`${field} must be a valid ISO 8601 timestamp.`);
  }
  return parsed;
}

// --- PassDefinition ---------------------------------------------------------

export interface PassDefinitionFields {
  name: string;
  description: string | null;
  defaultValiditySeconds: number | null;
}

const CREATE_DEFINITION_KEYS = new Set([
  "name",
  "description",
  "defaultValiditySeconds"
]);
const UPDATE_DEFINITION_KEYS = new Set([
  "name",
  "description",
  "state",
  "defaultValiditySeconds"
]);

export function parseCreatePassDefinitionInput(
  input: unknown
): PassDefinitionFields {
  if (!isPlainObject(input)) {
    fail("Pass definition creation input must be an object.");
  }
  rejectUnknownKeys(input, CREATE_DEFINITION_KEYS, "Pass definition creation");
  if (!("name" in input)) {
    fail("Pass definition name is required.");
  }
  return {
    name: validateName(input.name),
    description: validateDescription(input.description),
    defaultValiditySeconds:
      "defaultValiditySeconds" in input && input.defaultValiditySeconds !== undefined
        ? validateDefaultValiditySeconds(input.defaultValiditySeconds)
        : null
  };
}

export interface PassDefinitionPatch extends Partial<PassDefinitionFields> {
  state?: PassDefinitionState;
}

export function parseUpdatePassDefinitionInput(
  input: unknown
): PassDefinitionPatch {
  if (!isPlainObject(input)) {
    fail("Pass definition update input must be an object.");
  }
  rejectUnknownKeys(input, UPDATE_DEFINITION_KEYS, "Pass definition update");

  const patch: PassDefinitionPatch = {};
  let provided = 0;

  if ("name" in input && input.name !== undefined) {
    patch.name = validateName(input.name);
    provided += 1;
  }
  if ("description" in input) {
    // `null` explicitly clears the description.
    patch.description = validateDescription(input.description);
    provided += 1;
  }
  if ("state" in input && input.state !== undefined) {
    if (!isPassDefinitionState(input.state)) {
      fail('Pass definition state must be "active" or "inactive".');
    }
    patch.state = input.state;
    provided += 1;
  }
  if (
    "defaultValiditySeconds" in input &&
    input.defaultValiditySeconds !== undefined
  ) {
    patch.defaultValiditySeconds = validateDefaultValiditySeconds(
      input.defaultValiditySeconds
    );
    provided += 1;
  }

  if (provided === 0) {
    fail("Pass definition update must include at least one mutable field.");
  }
  return patch;
}

// --- Pass issuance ----------------------------------------------------------

export interface IssuePassInput {
  passDefinitionId: string;
  memberId: string;
  /** ISO 8601 instant; defaults to issuance time. May be in the future. */
  validFrom?: Date;
  /**
   * ISO 8601 instant, or `null` to force a non-expiring Pass (overrides
   * the definition default). When omitted, the definition's
   * defaultValiditySeconds applies; if that is also absent the Pass
   * does not expire.
   */
  expiresAt?: Date | null;
}

const ISSUE_KEYS = new Set(["passDefinitionId", "memberId", "validFrom", "expiresAt"]);

export function parseIssuePassInput(input: unknown): IssuePassInput {
  if (!isPlainObject(input)) {
    fail("Pass issuance input must be an object.");
  }
  rejectUnknownKeys(input, ISSUE_KEYS, "Pass issuance");
  if (!("passDefinitionId" in input)) {
    fail("passDefinitionId is required.");
  }
  if (!("memberId" in input)) {
    fail("memberId is required.");
  }

  const result: IssuePassInput = {
    passDefinitionId: requireId(input.passDefinitionId, "passDefinitionId"),
    memberId: requireId(input.memberId, "memberId")
  };

  if ("validFrom" in input && input.validFrom !== undefined) {
    result.validFrom = parseTimestamp(input.validFrom, "validFrom");
  }
  if ("expiresAt" in input) {
    if (input.expiresAt === null) {
      result.expiresAt = null;
    } else {
      result.expiresAt = parseTimestamp(input.expiresAt, "expiresAt");
    }
  }

  return result;
}

// --- Pass state -------------------------------------------------------------

const PASS_STATE_KEYS = new Set(["state"]);

export function parsePassStateInput(input: unknown): { state: PassState } {
  if (!isPlainObject(input)) {
    fail("Pass state input must be an object.");
  }
  rejectUnknownKeys(input, PASS_STATE_KEYS, "Pass state update");
  if (!("state" in input) || !isPassState(input.state)) {
    fail('Pass state must be one of "active", "suspended", "revoked".');
  }
  return { state: input.state };
}

// --- List queries ------------------------------------------------------------

export interface PassListQuery {
  cursor: AdminCursor | null;
  limit: number;
  memberId?: string;
  passDefinitionId?: string;
  state?: PassState;
}

const PASS_LIST_KEYS = new Set([
  "cursor",
  "limit",
  "memberId",
  "passDefinitionId",
  "state"
]);

/**
 * Pass listing accepts the shared cursor/limit contract plus optional
 * equality filters. Unknown parameters are rejected.
 */
export function parsePassListQuery(query: unknown): PassListQuery {
  if (!isPlainObject(query)) {
    fail("List query must be an object.");
  }
  for (const key of Object.keys(query)) {
    if (!PASS_LIST_KEYS.has(key)) {
      fail(`Unsupported list parameter "${key}".`);
    }
  }

  const result: PassListQuery = {
    cursor: null,
    limit: 20
  };

  if (query.cursor !== undefined) {
    if (typeof query.cursor !== "string") {
      fail("Pagination cursor must be a string.");
    }
    const cursor = decodeCommunityCursor(query.cursor);
    if (!cursor) {
      fail("Pagination cursor is malformed.");
    }
    result.cursor = cursor;
  }

  if (query.limit !== undefined) {
    let candidate: unknown = query.limit;
    if (typeof candidate === "string" && /^[0-9]+$/.test(candidate)) {
      candidate = Number(candidate);
    }
    if (
      typeof candidate !== "number" ||
      !Number.isInteger(candidate) ||
      candidate < 1 ||
      candidate > 100
    ) {
      fail("Page size must be an integer between 1 and 100.");
    }
    result.limit = candidate;
  }

  if (query.memberId !== undefined) {
    result.memberId = requireId(query.memberId, "memberId");
  }
  if (query.passDefinitionId !== undefined) {
    result.passDefinitionId = requireId(
      query.passDefinitionId,
      "passDefinitionId"
    );
  }
  if (query.state !== undefined) {
    if (!isPassState(query.state)) {
      fail('state filter must be one of "active", "suspended", "revoked".');
    }
    result.state = query.state;
  }

  return result;
}
