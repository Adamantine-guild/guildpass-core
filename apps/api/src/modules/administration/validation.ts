import { AppError } from "../../errors/app-error.js";
import { parseClientAccount } from "../auth/stellar-challenge.js";
import { isCommunityPermission } from "../authorisation/permissions.js";
import { isMembershipState } from "./lifecycle.js";
import type { MembershipState } from "./types.js";

/**
 * Deterministic input validation for community administration.
 * Every parser accepts `unknown`, rejects unknown keys and throws
 * `AppError(VALIDATION_FAILED)` — never silently coerces or strips.
 */

const ROLE_NAME_MIN = 1;
const ROLE_NAME_MAX = 50;
const ROLE_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ROLE_DESCRIPTION_MAX = 500;
const MAX_ONBOARD_ROLE_IDS = 20;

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

// --- Members -------------------------------------------------------------

export interface OnboardMemberInput {
  /** Canonical G... Stellar account address to onboard. */
  walletAddress: string;
  /** Optional same-community role ids to assign at onboarding. */
  roleIds?: string[];
}

const ONBOARD_KEYS = new Set(["walletAddress", "roleIds"]);

export function parseOnboardMemberInput(input: unknown): OnboardMemberInput {
  if (!isPlainObject(input)) {
    fail("Member onboarding input must be an object.");
  }
  rejectUnknownKeys(input, ONBOARD_KEYS, "Member onboarding");
  if (!("walletAddress" in input)) {
    fail("walletAddress is required.");
  }
  // Reuses the SEP-10 account parser: canonical G... addresses only,
  // M... muxed accounts rejected.
  const { address } = parseClientAccount(input.walletAddress);

  const result: OnboardMemberInput = { walletAddress: address };

  if ("roleIds" in input && input.roleIds !== undefined) {
    if (!Array.isArray(input.roleIds)) {
      fail("roleIds must be an array of role ids.");
    }
    if (input.roleIds.length > MAX_ONBOARD_ROLE_IDS) {
      fail(`roleIds must contain at most ${MAX_ONBOARD_ROLE_IDS} entries.`);
    }
    const seen = new Set<string>();
    result.roleIds = input.roleIds.map((value) => {
      if (typeof value !== "string" || value.trim().length === 0) {
        fail("roleIds must contain non-empty role id strings.");
      }
      const id = value.trim();
      if (seen.has(id)) {
        fail("roleIds must not contain duplicates.");
      }
      seen.add(id);
      return id;
    });
  }

  return result;
}

// --- Membership transitions ----------------------------------------------

export interface MembershipPatchInput {
  state?: MembershipState;
  /** ISO 8601 instant, or null to clear the expiry. */
  expiresAt?: Date | null;
}

const MEMBERSHIP_PATCH_KEYS = new Set(["state", "expiresAt"]);

export function parseMembershipPatchInput(input: unknown): MembershipPatchInput {
  if (!isPlainObject(input)) {
    fail("Membership update input must be an object.");
  }
  rejectUnknownKeys(input, MEMBERSHIP_PATCH_KEYS, "Membership update");

  const patch: MembershipPatchInput = {};
  let provided = 0;

  if ("state" in input && input.state !== undefined) {
    if (!isMembershipState(input.state)) {
      fail('Membership state must be one of "active", "suspended", "revoked".');
    }
    patch.state = input.state;
    provided += 1;
  }

  if ("expiresAt" in input) {
    if (input.expiresAt === null) {
      patch.expiresAt = null;
      provided += 1;
    } else if (typeof input.expiresAt === "string") {
      const parsed = new Date(input.expiresAt);
      if (Number.isNaN(parsed.getTime())) {
        fail("expiresAt must be a valid ISO 8601 timestamp or null.");
      }
      patch.expiresAt = parsed;
      provided += 1;
    } else {
      fail("expiresAt must be an ISO 8601 timestamp string or null.");
    }
  }

  if (provided === 0) {
    fail("Membership update must include at least one mutable field.");
  }

  return patch;
}

// --- Roles ----------------------------------------------------------------

export function validateRoleName(raw: unknown): string {
  if (typeof raw !== "string") {
    fail("Role name must be a string.");
  }
  const name = raw.trim();
  if (name.length < ROLE_NAME_MIN || name.length > ROLE_NAME_MAX) {
    fail(`Role name must be between ${ROLE_NAME_MIN} and ${ROLE_NAME_MAX} characters.`);
  }
  if (!ROLE_NAME_PATTERN.test(name)) {
    fail("Role name must be lowercase alphanumeric segments separated by single hyphens.");
  }
  return name;
}

export function validateRoleDescription(raw: unknown): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (typeof raw !== "string") {
    fail("Role description must be a string or null.");
  }
  const description = raw.trim();
  if (description.length > ROLE_DESCRIPTION_MAX) {
    fail(`Role description must be at most ${ROLE_DESCRIPTION_MAX} characters.`);
  }
  return description.length === 0 ? null : description;
}

/**
 * Validates a permission array against the community vocabulary:
 * every entry must be a known permission, duplicates are rejected and
 * at least one permission is required (a permission-less role grants
 * nothing and is rejected as meaningless input).
 */
export function validateRolePermissions(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    fail("permissions must be an array of permission strings.");
  }
  if (raw.length === 0) {
    fail("permissions must contain at least one permission.");
  }
  const seen = new Set<string>();
  const permissions: string[] = [];
  for (const value of raw) {
    if (typeof value !== "string" || !isCommunityPermission(value)) {
      fail(`Unknown permission "${String(value)}".`);
    }
    if (seen.has(value)) {
      fail(`Duplicate permission "${value}".`);
    }
    seen.add(value);
    permissions.push(value);
  }
  return permissions;
}

const CREATE_ROLE_KEYS = new Set(["name", "description", "permissions"]);
const UPDATE_ROLE_KEYS = new Set(["name", "description", "permissions"]);

export function parseCreateRoleInput(input: unknown): {
  name: string;
  description: string | null;
  permissions: string[];
} {
  if (!isPlainObject(input)) {
    fail("Role creation input must be an object.");
  }
  rejectUnknownKeys(input, CREATE_ROLE_KEYS, "Role creation");
  if (!("name" in input)) {
    fail("Role name is required.");
  }
  if (!("permissions" in input)) {
    fail("permissions are required.");
  }
  return {
    name: validateRoleName(input.name),
    description: validateRoleDescription(input.description),
    permissions: validateRolePermissions(input.permissions)
  };
}

export function parseUpdateRoleInput(input: unknown): {
  name?: string;
  description?: string | null;
  permissions?: string[];
} {
  if (!isPlainObject(input)) {
    fail("Role update input must be an object.");
  }
  rejectUnknownKeys(input, UPDATE_ROLE_KEYS, "Role update");

  const patch: { name?: string; description?: string | null; permissions?: string[] } = {};
  let provided = 0;

  if ("name" in input && input.name !== undefined) {
    patch.name = validateRoleName(input.name);
    provided += 1;
  }
  if ("description" in input) {
    // `null` explicitly clears the description.
    patch.description = validateRoleDescription(input.description);
    provided += 1;
  }
  if ("permissions" in input && input.permissions !== undefined) {
    patch.permissions = validateRolePermissions(input.permissions);
    provided += 1;
  }

  if (provided === 0) {
    fail("Role update must include at least one mutable field.");
  }
  return patch;
}

// --- Role assignment -------------------------------------------------------

const ASSIGN_KEYS = new Set(["roleId"]);

export function parseAssignRoleInput(input: unknown): { roleId: string } {
  if (!isPlainObject(input)) {
    fail("Role assignment input must be an object.");
  }
  rejectUnknownKeys(input, ASSIGN_KEYS, "Role assignment");
  if (
    !("roleId" in input) ||
    typeof input.roleId !== "string" ||
    input.roleId.trim().length === 0
  ) {
    fail("roleId is required.");
  }
  return { roleId: input.roleId.trim() };
}
