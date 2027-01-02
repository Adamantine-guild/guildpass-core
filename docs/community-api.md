# GuildPass Core — Community HTTP API (v1)

This document is the human-readable contract for the versioned Community
HTTP API implemented in Phases 05–06. The machine-readable contract is
served by the API itself at `GET /openapi.json` (OpenAPI 3.x, generated
from the actual registered Fastify route schemas — there is no
interactive docs UI).

> Status: implemented on `feat/core-memberships-roles`. Not merged to
> `main`. This API is **not mainnet-ready or production-ready**; see
> `docs/authentication.md` for the restricted Stellar auth limitations.

## Conventions

- **Namespace**: all business endpoints live under `/v1`. GuildPass V2 is
  the product generation; `v1` is the first version of the public HTTP
  contract — the numbers are unrelated.
- **Authentication**: every `/v1` endpoint requires
  `Authorization: Bearer <access-token>` where the token is the JWT
  issued by `POST /auth` (SEP-10 wallet authentication). Authentication
  alone never grants Community access — every operation enforces
  database-backed, community-scoped authorisation.
- **Community is canonical**: the backend entity is `Community`. "Guild"
  is a product-facing alias only; there are no `/guilds` routes.
- **Dates**: UTC ISO 8601 strings (`2027-01-01T12:00:00.000Z`).
- **Pagination**: keyset cursor over `(createdAt, id)`; `cursor` and
  `limit` query params; default limit 20, maximum 100; `nextCursor` is
  `null` on the last page. Cursors are opaque positions, not a security
  boundary.
- **Validation**: strict — unknown request fields are rejected with 400
  (`additionalProperties: false`, no AJV type coercion). `limit` is
  validated numerically by the service (integer, 1–100).
- **Errors**: consistent envelope `{ "error": { "code", "message",
  "correlationId" } }`; see `docs/architecture.md` §26 for the full code
  list.
- **Rate limiting**: `POST /v1/communities` is limited to 10 requests /
  minute / client IP via a **process-local** sliding-window limiter
  (`@guildpass/rate-limit`). It is NOT distributed — a multi-instance
  deployment needs a shared store. No billing, quotas or community-count
  limits exist yet.

## Resource concealment

Nonexistent Communities and Communities the caller cannot access both
return `404 RESOURCE_NOT_FOUND`. The API never reveals whether an
inaccessible Community exists. The same policy applies to GET and PATCH.

---

## Endpoints

### `GET /health` — liveness (unauthenticated)

Returns `{ "status": "ok" }`. No dependencies checked.

### `GET /ready` — readiness (unauthenticated)

Runs `SELECT 1` against PostgreSQL with a timeout; returns 200 or 503.

### `GET /auth` — SEP-10 challenge (unauthenticated)

Query: `account` (required), `home_domain`, `client_domain`, `memo`.
Returns `{ "transaction": "<base64 XDR>", "network_passphrase": "..." }`.
Rate limited: 10/min/IP (process-local).

### `POST /auth` — verify challenge (unauthenticated)

Body: `{ "transaction": "<signed XDR>" }` — unknown fields rejected.
Returns `{ "token", "expiresIn", "expiresAt", "wallet": { id, address,
network } }`. Rate limited: 20/min/IP (process-local).

### `GET /auth/me` — principal (bearer)

Returns `{ "walletId", "account", "network", "sessionId" }`.

### `POST /v1/communities` — create community (bearer)

Permission: none required beyond a valid session — creation bootstraps
ownership. Body:

```json
{ "name": "Example Community", "slug": "example-community" }
```

- `name`: trimmed string, 1–100 code points, no control characters.
- `slug`: explicitly supplied, canonical lowercase `a-z0-9` hyphenated,
  3–48 chars. Never auto-generated.
- Unknown fields — including any attempt to supply owner/wallet/role
  identity — are rejected with 400.

Success: `201` + `Location: /v1/communities/{id}` + body:

```json
{
  "id": "community-id",
  "name": "Example Community",
  "slug": "example-community",
  "createdAt": "2027-01-01T12:00:00.000Z",
  "updatedAt": "2027-01-01T12:00:00.000Z"
}
```

Errors: `400 VALIDATION_FAILED`, `401 AUTHENTICATION_REQUIRED`,
`409 CONFLICT` (duplicate slug), `429 RATE_LIMITED`, `500 INTERNAL_ERROR`.

**Atomicity**: one PostgreSQL transaction creates the Community, the
creator's Member record, an active Membership, an `owner`
RoleDefinition with the explicit MVP permission set, and the
RoleAssignment. Any failure rolls back everything — a Community can never
exist without its initial administrator.

### `GET /v1/communities` — list accessible communities (bearer)

Query: `cursor?`, `limit?` (integer 1–100, default 20).

Returns only Communities where the caller has a Member record, an
active unexpired Membership, and the `community:read` permission —
scoped in the database query itself, paginated over the authorised
dataset. No per-community authorisation queries.

```json
{
  "items": [ { "id": "...", "name": "...", "slug": "...",
               "createdAt": "...", "updatedAt": "..." } ],
  "nextCursor": null
}
```

Errors: `400 VALIDATION_FAILED` (bad cursor/limit), `401`, `429`, `500`.

### `GET /v1/communities/{communityId}` — get community (bearer)

Requires `community:read`. `404` for nonexistent or inaccessible
(concealment). `communityId` must be a non-empty string.

Errors: `400`, `401`, `404 RESOURCE_NOT_FOUND`, `500`.

### `PATCH /v1/communities/{communityId}` — update community (bearer)

Requires `community:update`. Body (at least one field):

```json
{ "name": "New name", "slug": "new-slug" }
```

`id`, `createdAt`, `updatedAt` and any ownership/role fields are
immutable — supplying them is rejected. Slug uniqueness is enforced by
the database; conflicts return `409`.

**Consistency**: the authorisation check and the update execute inside
one `SERIALIZABLE` transaction (`PrismaCommunityUnitOfWork`). A
concurrent membership suspension or permission revocation cannot be
silently bypassed — the transaction either observes the revocation
(→ 404) or commits first; serialization failures retry once.

Errors: `400`, `401`, `404`, `409 CONFLICT`, `500`.

---

## Ownership invariants (Phase 05, extended in Phase 06)

- Every publicly created Community has exactly one initial
  administrator: the authenticated creator.
- The administrator's Member record belongs to that Community; the
  Membership is `active` at creation; the RoleDefinition and
  RoleAssignment are scoped to the same Community via the existing
  compound foreign keys.
- Administrative permissions are the explicit MVP vocabulary persisted
  on the `owner` RoleDefinition — no wildcards, no role-name matching.
- Ownership cannot be changed through Community metadata updates.
- **Phase 06/06.1 additions**: the administrator-availability invariant
  (effective + durable) is enforced (see below); member onboarding,
  membership lifecycle, role management and role assignment endpoints
  exist. Still not implemented: ownership transfer, community
  deletion, public self-registration, invitation flows.

---

# Community administration API (Phase 06)

All administration endpoints live under
`/v1/communities/{communityId}/...`, require a bearer session, and are
covered by the same concealment policy: any authorisation denial —
including "not a member", "missing permission" or "community does not
exist" — returns `404 RESOURCE_NOT_FOUND`.

## Membership lifecycle

Persisted states: `active`, `suspended`, `revoked`. `expiresAt` is an
orthogonal instant, NOT a state: an `active` membership whose
`expiresAt` is in the past grants nothing (enforced by
`AuthorisationService` on every check).

Allowed transitions (authoritative FSM in
`modules/administration/lifecycle.ts`):

| From | To |
|---|---|
| *(create)* | `active` |
| `active` | `suspended`, `revoked` |
| `suspended` | `active`, `revoked` |
| `revoked` | `active` (reactivation — revocation is not an identity ban) |

Unknown states and unsupported transitions are rejected
(`400`/`409`). A Member without a Membership record has **no**
membership — never treated as active.

## Onboarding model

`POST .../members` is administrator-controlled: an authenticated admin
supplies a canonical Stellar `G...` address (`M...` muxed addresses are
rejected). The Wallet row is find-or-created on the **caller's**
network — a Wallet record is an identity row only and is never proof of
authentication. The wallet owner gains no privileges until they
authenticate AND hold an authorised role assignment. There is no public
join, invitation token, or self-registration.

**Transactional side effects (Phase 06.1)**: wallet resolution/creation,
Member+Membership creation and role assignment ALL run inside ONE
Serializable transaction that begins only AFTER the `members:manage`
(and, with `roleIds`, `roles:manage`) authorisation checks pass. An
unauthorised request therefore creates **no** Wallet record, and any
failure — including an unknown `roleIds` entry — rolls back every write,
leaving zero persistent side effects. Existing Wallet identities are
reused; concurrent onboarding preserves the `(address, network)` and
`(community, wallet)` uniqueness constraints.

Optional `roleIds` (max 20, no duplicates) assign same-community roles
at onboarding — a privilege-granting operation requiring `roles:manage`
plus the no-escalation rule below. Duplicate `(community, wallet)`
onboarding returns `409 CONFLICT`.

## Endpoints

### Members

| Method & path | Permission | Notes |
|---|---|---|
| `GET /v1/communities/{cid}/members` | `members:read` | keyset-paginated `MemberPage` |
| `POST /v1/communities/{cid}/members` | `members:manage` (+`roles:manage` w/ roleIds) | `201` MemberView |
| `GET /v1/communities/{cid}/members/{mid}` | `members:read` | MemberView or 404 |
| `PATCH /v1/communities/{cid}/members/{mid}/membership` | `members:manage` (+`roles:manage` when restoring access) | `{state?, expiresAt?}` → Membership |

MemberView: `{id, communityId, walletId, createdAt, updatedAt, wallet:
{id,address,network}, membership: Membership|null, roles: [{id,name}]}`.
Role entries are labels only — permissions come from RoleDefinitions.

### Roles

| Method & path | Permission | Notes |
|---|---|---|
| `GET /v1/communities/{cid}/roles` | `roles:read` | keyset-paginated RolePage |
| `POST /v1/communities/{cid}/roles` | `roles:manage` | `201` RoleDefinition |
| `GET /v1/communities/{cid}/roles/{rid}` | `roles:read` | RoleDefinition or 404 |
| `PATCH /v1/communities/{cid}/roles/{rid}` | `roles:manage` | `{name?, description?, permissions?}` |
| `DELETE /v1/communities/{cid}/roles/{rid}` | `roles:manage` | `204`; assignments cascade |

Role name: `^[a-z0-9]+(-[a-z0-9]+)*$`, 1–50 chars, unique per community.
Description: ≤500 chars or null. `permissions`: non-empty array drawn
exclusively from the community vocabulary; duplicates and unknown
strings are rejected.

### Role assignments

| Method & path | Permission | Notes |
|---|---|---|
| `POST /v1/communities/{cid}/members/{mid}/roles` | `roles:manage` | body `{roleId}` → `201` RoleAssignment |
| `DELETE /v1/communities/{cid}/members/{mid}/roles/{rid}` | `roles:manage` | `204` |

## Privilege-granting policy (no escalation)

An actor holding `roles:manage` may only grant authority they already
possess:

- Creating or updating a role: the new `permissions` set must be a
  **subset of the actor's own currently granted permissions**.
- Assigning a role (including at onboarding): the role's permission set
  must be a subset of the actor's own permissions.
- Violations return `403 PERMISSION_DENIED`.

Consequences: a limited role-manager cannot mint or assign a role
carrying permissions they lack (e.g. `passes:manage`,
`access:manage`), cannot self-elevate, and cannot launder authority
through a confederate's assignment. Role **names** grant nothing.

### Membership restoration is privilege-granting

Any membership mutation that moves a Membership from *ineffective* to
*effective* — `suspended`/`revoked` → `active`, or an expired membership
extended into the future or cleared to non-expiring — **restores**
permissions and is treated as a grant: it requires `roles:manage` in
addition to `members:manage`. Combined `{state, expiresAt}` patches are
evaluated on the resulting state. Restoration by an actor lacking
`roles:manage` returns `403 PERMISSION_DENIED`.

### Destructive-authority boundary

An actor may not control members or roles whose permissions exceed
their own. Concretely, inside the mutation transaction:

- **Membership mutations** (`PATCH .../membership`): the member's
  UNION of assigned-role permissions must be a subset of the actor's
  own permissions — otherwise `403 PERMISSION_DENIED`. A limited
  member-manager therefore cannot suspend, revoke, expire or restore a
  more privileged member (including the community's administrators).
- **Role update / delete / assignment removal**: the role's CURRENT
  `permissions` set must be a subset of the actor's own — a limited
  role-manager cannot rename, weaken, delete or unassign a more
  privileged role, even when another administrator remains.

A full administrator (union ⊇ every permission) is unaffected, and
self-management remains possible subject to the administrator
invariant below. These checks evaluate the member/role permission set
exactly as persisted — including any legacy unknown permission strings,
which fail closed.

## Administrator-availability invariant

Two administrator classes are distinguished:

- **Effective administrator**: Membership `active` AND unexpired at
  check time AND union of role permissions covers
  `EFFECTIVE_ADMIN_PERMISSIONS`.
- **Durable administrator**: same, but with `expiresAt = null` — the
  membership can never expire, so administrative authority cannot be
  lost through the passage of time.

```
community:read, members:read, members:manage, roles:read, roles:manage
```

(`community:update` is deliberately not required — metadata updates are
not needed to recover administrative control.) The role name `owner`
is irrelevant; any role combination qualifying counts, including
permissions distributed across multiple roles.

**Policy**: every normally provisioned Community retains ≥1 durable
administrator; other administrators may hold expiring memberships.
Every supported mutation is checked inside the transaction:

- if ≥1 durable admin existed before, ≥1 must remain after — this
  rejects suspending/revoking the final durable admin, assigning it a
  **future or past** `expiresAt`, stripping qualifying permissions,
  removing qualifying assignments, or deleting a required role — even
  when temporary (expiring) administrators remain effective;
- if no durable admin existed but ≥1 effective admin did, ≥1 effective
  admin must remain after.

Violations return `409 CONFLICT` and roll back. **Concurrency**: all
guarded mutations run inside ONE `SERIALIZABLE` PostgreSQL transaction
(`PrismaAdministrationUnitOfWork`, ≤5 retries on P2034/P2028). The
Community row lock (`SELECT ... FOR UPDATE`) is acquired BEFORE any
security-sensitive read — authorisation, authority-boundary and
administrator checks all observe the same serialised snapshot — and is
held for the whole mutation. Two admins cannot simultaneously convert
their memberships to expiring, strip each other's roles, or remove each
other: their transactions serialise on the community lock. Verified by
adversarial concurrency tests against real PostgreSQL.

**Legacy violations**: if data already lacks a durable (or effective)
administrator, the corresponding guard does not fire (before = 0) —
operations proceed but cannot make things worse silently, and no
administrator is fabricated. Recovery requires an authorised operator
flow (documented limitation).

## Transaction boundaries

- Onboarding: ONE Serializable tx covering the community lock,
  authorisation, optional role checks, Wallet find-or-create, Member +
  Membership insert and role assignments. Any failure — including
  authorisation denial — rolls back every write.
- Membership updates and all role mutations: ONE Serializable tx each
  covering the community lock (acquired before security-sensitive
  reads), authorisation, authority-boundary checks, the write and the
  administrator guard. The evaluation clock is sampled inside each
  transaction attempt, so retries never use a stale timestamp.
- Interactive transactions use `maxWait` 15s / `timeout` 30s (remote
  pooled PostgreSQL can exceed Prisma's 5s default while waiting on
  the community lock); P2034 and P2028 are retried ≤5 times, after
  which a `409 CONFLICT` is returned.
- Reads (`list`, `getById`) authorise against current persisted state
  outside a transaction — a just-committed revocation is visible on the
  very next request.

## Pagination

Members and roles share the community cursor convention: opaque
keyset cursor over `(createdAt, id)`, default limit 20, max 100,
`nextCursor: null` on the last page. Ordering is deterministic; inserts
and membership/role changes never reshuffle pages.

## Error codes (additions)

| Code | HTTP | Meaning |
|---|---|---|
| `PERMISSION_DENIED` | 403 | Privilege-escalation attempt (grant/assign beyond actor authority), membership restoration without `roles:manage`, or control of a member/role more privileged than the actor |
| `CONFLICT` | 409 | Duplicate member/role/assignment, illegal transition, last-admin violation |

All other Phase 05 codes apply unchanged.

## Error codes

| Code | HTTP | Meaning |
|---|---|---|
| `VALIDATION_FAILED` | 400 | Malformed body/query/params, unknown fields, empty update |
| `AUTHENTICATION_REQUIRED` | 401 | Missing/invalid/expired bearer token |
| `RESOURCE_NOT_FOUND` | 404 | Missing or inaccessible community (concealment) |
| `CONFLICT` | 409 | Duplicate slug on create or update |
| `RATE_LIMITED` | 429 | Creation/auth rate limit exceeded |
| `INTERNAL_ERROR` | 500 | Unexpected failure (safe message only) |
| `SERVICE_UNAVAILABLE` | 503 | Readiness probe failure |

Every error response carries the request `correlationId`.

## SDK notes

- Base URL + `GET /openapi.json` is the contract source of truth.
- Tokens expire (`expiresIn` seconds); re-run the SEP-10 flow on 401.
- `nextCursor` is opaque — pass it back verbatim as `cursor`.
