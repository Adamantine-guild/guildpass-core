# GuildPass Core — Pass Lifecycle HTTP API (v1)

This document is the human-readable contract for the Pass lifecycle
implemented in Phase 07, stacked on the Phase 06.1 administration API.
The machine-readable contract is served by the API itself at
`GET /openapi.json` (generated from the actual registered Fastify route
schemas).

> Status: implemented on `feat/core-pass-lifecycle`. Not merged to
> `main`. Off-chain credentials only — no on-chain minting, no Access
> policy engine, no credential transfer.

## Domain model

Two distinct entities — do not conflate them with Membership:

- **PassDefinition** — a reusable, community-controlled credential
  template (`name`, optional `description`, `state`, optional
  `defaultValiditySeconds`). An `active` definition permits new
  issuance; `inactive` blocks new issuance **without** affecting
  already-issued Passes. Definitions can be reactivated.
- **Pass** — an individual off-chain credential issued under a
  PassDefinition to a specific community Member (`memberId`), recording
  the issuing Member (`issuedByMemberId`). Passes are non-transferable,
  grant **no** permissions, and are never hard-deleted.

A Member may hold zero or many Passes (one *live* Pass per
definition). A Member may belong to a Community without any Passes.
Issuance never creates membership; possession never bypasses
membership state.

## Lifecycle semantics

### PassDefinition

`active` ⇄ `inactive`. Unknown states rejected; transitions validated
by the authoritative FSM in `modules/passes/lifecycle.ts`.

### Issued Pass

Persisted states: `active`, `suspended`, `revoked`.
`validFrom`/`expiresAt` are orthogonal instants — **no** persisted
`expired` state; expiration is derived. `expiresAt = null` means
non-expiring. Validity interval: `validFrom <= now < expiresAt`.

| From | To |
|---|---|
| *(issue)* | `active` |
| `active` | `suspended`, `revoked` |
| `suspended` | `active`, `revoked` |
| `revoked` | *(terminal — nothing)* |

Repeating the identical mutation is an idempotent no-op returning the
current record; any other invalid transition is `409 CONFLICT`.
Revocation persists `revokedAt` and can never be undone through the API
— replacements get new Pass identifiers.

### Derived validity

Every Pass view carries `validity: { valid, reason }` computed by the
framework-independent `evaluatePassValidity` (injectable clock):

- `NOT_YET_VALID` — `now < validFrom`
- `EXPIRED` — `expiresAt <= now`
- `SUSPENDED` — persisted state `suspended`
- `REVOKED` — persisted state `revoked`
- `MEMBERSHIP_INACTIVE` — holder's Membership missing/suspended/
  revoked/expired
- `UNKNOWN_STATE` — fail-closed for unrecognised persisted states

Membership interaction: suspending/revoking/expiring a holder's
Membership makes otherwise-active Passes operationally unusable **without
rewriting any Pass row**; restoring the Membership restores validity
subject to the Pass's own rules. A revoked Pass stays revoked
regardless of Membership restoration.

## Issuance rules

`POST .../passes` requires ALL of, evaluated inside one Serializable
transaction under the community lock:

- `passes:manage` permission (current persisted state);
- existing PassDefinition in the same community, state `active`;
- existing Member in the same community;
- holder Membership `active` and unexpired;
- valid interval: `validFrom` defaults to now (may be future-dated),
  `expiresAt` = explicit request value (explicit `null` = non-expiring)
  else definition `defaultValiditySeconds` else non-expiring; must be
  strictly after `validFrom` and in the future.

**Issuer identity** is always the authenticated principal's Member
record (`issuedByMemberId`) — never request-supplied.

**Duplicate policy**: at most one non-revoked Pass per
`(communityId, passDefinitionId, memberId)` — checked inside the
transaction; a second live issuance returns `409 CONFLICT`. Revoked
Passes do not block re-issuance (a replacement is a NEW Pass id).
Concurrent duplicate issuance is serialised by the community lock +
Serializable retry: exactly one wins.

## Permission policy

| Operation | Permission |
|---|---|
| Definition create/update | `passes:manage` |
| Definition list/get | `passes:read` |
| Pass issue / state update | `passes:manage` |
| Pass list/get | `passes:read` |
| `GET /v1/me/passes` | bearer session only (self-service) |

Self-service derives holder identity from the JWT wallet — never a
caller-supplied id — and returns the caller's Passes across all
communities **including** suspended/expired/revoked history. It grants
no community access and reveals nothing about other holders. Suspended
or revoked members may still inspect their own historical credentials.

All denials use the standard `404 RESOURCE_NOT_FOUND` concealment.

## Endpoints

All under `/v1`, bearer-authenticated, strict schemas
(`additionalProperties: false`), keyset pagination (default 20, max
100), ISO 8601 UTC timestamps.

### PassDefinitions

| Method | Path | Permission | Notes |
|---|---|---|---|
| `POST` | `/v1/communities/{cid}/pass-definitions` | `passes:manage` | 201; `{name, description?, defaultValiditySeconds?}` |
| `GET` | `/v1/communities/{cid}/pass-definitions` | `passes:read` | paginated |
| `GET` | `/v1/communities/{cid}/pass-definitions/{did}` | `passes:read` | |
| `PATCH` | `/v1/communities/{cid}/pass-definitions/{did}` | `passes:manage` | `{name?, description?, state?, defaultValiditySeconds?}` |

Duplicate `(communityId, name)` → `409 CONFLICT`.
`defaultValiditySeconds` bounds: integer in `[60, 315360000]`
(1 minute – 10 years) when provided.

### Issued Passes

| Method | Path | Permission | Notes |
|---|---|---|---|
| `POST` | `/v1/communities/{cid}/passes` | `passes:manage` | 201; `{passDefinitionId, memberId, validFrom?, expiresAt?}` |
| `GET` | `/v1/communities/{cid}/passes` | `passes:read` | filters: `memberId`, `passDefinitionId`, `state` |
| `GET` | `/v1/communities/{cid}/passes/{pid}` | `passes:read` | includes `validity` |
| `PATCH` | `/v1/communities/{cid}/passes/{pid}/state` | `passes:manage` | `{state}`; idempotent repeat, else 409 |

Pass response:

```json
{
  "id": "...",
  "communityId": "...",
  "passDefinitionId": "...",
  "memberId": "...",
  "issuedByMemberId": "...",
  "state": "active",
  "issuedAt": "2027-01-02T12:00:00.000Z",
  "validFrom": "2027-01-02T12:00:00.000Z",
  "expiresAt": "2027-01-09T12:00:00.000Z",
  "revokedAt": null,
  "createdAt": "...",
  "updatedAt": "...",
  "validity": { "valid": true, "reason": null }
}
```

### Holder self-service

| Method | Path | Permission | Notes |
|---|---|---|---|
| `GET` | `/v1/me/passes` | bearer session | caller's Passes, all communities, incl. history |

## Database enforcement

- `PassDefinition`: unique `(communityId, name)`; unique `(id,
  communityId)` backing the compound FK.
- `Pass`: compound FKs `(passDefinitionId, communityId) →
  PassDefinition(id, communityId)`, `(memberId, communityId) →
  Member(id, communityId)`, `(issuedByMemberId, communityId) →
  Member(id, communityId)` — cross-community references are impossible
  at the database level (ON DELETE CASCADE only with the Community;
  no member/definition/pass deletion API exists).
- Indexes: community, member, definition, issuer lookups.

## Transaction boundaries

Every security-sensitive mutation (definition create/update, issuance,
state change) runs inside a Serializable transaction with bounded
retry (`MAX_SERIALIZATION_ATTEMPTS = 5`, shared
`serializable-transaction.ts`): community lock first, then current
permission + eligibility re-evaluated on every attempt with a fresh
clock. Pass issuance, definition deactivation, membership suspension
and permission revocation are therefore serialised per community.

## Deferred to later phases

- On-chain minting / Soroban sync (Phase 11): PostgreSQL is the
  authoritative store; stable Pass ids, issuer and lifecycle
  timestamps are preserved for future synchronisation. No fake tx
  hashes, contract addresses or minting statuses exist.
- Access evaluation / policy engine (Phase 08): `evaluatePassValidity`
  is the reusable primitive; there is deliberately no public Access
  decision endpoint.
- Credential transfer, NFT metadata, Activity persistence.
