import type {
  Pass,
  PassDefinition,
  PassDefinitionState,
  PassState,
  PassValidity,
  PassValidityReason
} from "@guildpass/shared-types";

/**
 * Pass domain contracts (definitions, issued credentials, validity).
 * Framework-independent: no Fastify, no Prisma types.
 */

export type {
  Pass,
  PassDefinition,
  PassDefinitionState,
  PassState,
  PassValidity,
  PassValidityReason
};

/** Keyset cursor shape shared with the administration listings. */
export type { AdminCursor } from "../administration/types.js";

export interface PassDefinitionPage {
  items: PassDefinition[];
  nextCursor: string | null;
}

/** Persisted Pass plus the holder's membership context for validity. */
export interface PassWithHolder extends Pass {
  holderMembership: { state: string; expiresAt: Date | null } | null;
}

export interface PassRecordPage {
  items: PassWithHolder[];
  nextCursor: string | null;
}

/** API-facing Pass view: persisted fields plus derived validity. */
export interface PassView extends Pass {
  validity: PassValidity;
}

export interface PassPage {
  items: PassView[];
  nextCursor: string | null;
}
