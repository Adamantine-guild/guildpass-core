import { AppError } from "../../errors/app-error.js";

/**
 * Deterministic Community input validation.
 *
 * All functions accept `unknown` and either return a normalised value or
 * throw `AppError(VALIDATION_FAILED)`. Unknown keys are rejected so
 * callers cannot smuggle immutable or unrelated fields through.
 */

export const COMMUNITY_NAME_MIN_LENGTH = 1;
export const COMMUNITY_NAME_MAX_LENGTH = 100;

export const COMMUNITY_SLUG_MIN_LENGTH = 3;
export const COMMUNITY_SLUG_MAX_LENGTH = 48;

/**
 * Canonical slug format: lowercase ASCII alphanumeric segments joined by
 * single hyphens. No leading/trailing hyphen, no consecutive hyphens,
 * no uppercase (uppercase input is rejected rather than silently
 * normalised, keeping the canonical form unambiguous).
 */
export const COMMUNITY_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const NAME_CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/;
const ALLOWED_CREATE_KEYS = new Set(["name", "slug"]);
const ALLOWED_UPDATE_KEYS = new Set(["name", "slug"]);

function fail(message: string): never {
  throw new AppError("VALIDATION_FAILED", message);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rejectUnknownKeys(
  input: Record<string, unknown>,
  allowed: Set<string>,
  context: string
): void {
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      fail(`${context} does not support the field "${key}".`);
    }
  }
}

/** Unicode code-point length (not UTF-16 units). */
function codePointLength(value: string): number {
  return [...value].length;
}

export function validateCommunityName(raw: unknown): string {
  if (typeof raw !== "string") {
    fail("Community name must be a string.");
  }
  const name = raw.trim();
  const length = codePointLength(name);
  if (length < COMMUNITY_NAME_MIN_LENGTH) {
    fail("Community name must not be empty.");
  }
  if (length > COMMUNITY_NAME_MAX_LENGTH) {
    fail(
      `Community name must be at most ${COMMUNITY_NAME_MAX_LENGTH} characters.`
    );
  }
  if (NAME_CONTROL_CHARS.test(name)) {
    fail("Community name must not contain control characters.");
  }
  return name;
}

export function validateCommunitySlug(raw: unknown): string {
  if (typeof raw !== "string") {
    fail("Community slug must be a string.");
  }
  const length = raw.length;
  if (length < COMMUNITY_SLUG_MIN_LENGTH || length > COMMUNITY_SLUG_MAX_LENGTH) {
    fail(
      `Community slug must be between ${COMMUNITY_SLUG_MIN_LENGTH} and ${COMMUNITY_SLUG_MAX_LENGTH} characters.`
    );
  }
  if (!COMMUNITY_SLUG_PATTERN.test(raw)) {
    fail(
      "Community slug must be lowercase alphanumeric segments separated by single hyphens."
    );
  }
  return raw;
}

export function parseCreateCommunityInput(input: unknown): {
  name: string;
  slug: string;
} {
  if (!isPlainObject(input)) {
    fail("Community creation input must be an object.");
  }
  rejectUnknownKeys(input, ALLOWED_CREATE_KEYS, "Community creation");

  if (!("name" in input)) {
    fail("Community name is required.");
  }
  if (!("slug" in input)) {
    fail("Community slug is required.");
  }

  return {
    name: validateCommunityName(input.name),
    slug: validateCommunitySlug(input.slug)
  };
}

export function parseUpdateCommunityInput(input: unknown): {
  name?: string;
  slug?: string;
} {
  if (!isPlainObject(input)) {
    fail("Community update input must be an object.");
  }
  rejectUnknownKeys(input, ALLOWED_UPDATE_KEYS, "Community update");

  const patch: { name?: string; slug?: string } = {};
  let provided = 0;

  if ("name" in input) {
    patch.name = validateCommunityName(input.name);
    provided += 1;
  }
  if ("slug" in input) {
    patch.slug = validateCommunitySlug(input.slug);
    provided += 1;
  }

  if (provided === 0) {
    fail("Community update must include at least one mutable field.");
  }

  return patch;
}
