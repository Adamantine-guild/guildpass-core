# GuildPass Core — Community HTTP API (v1)

This document is the human-readable contract for the versioned Community
HTTP API implemented in Phase 05. The machine-readable contract is served
by the API itself at `GET /openapi.json` (OpenAPI 3.x, generated from the
actual registered Fastify route schemas — there is no interactive docs
UI).

> Status: implemented on `feat/core-community-api`. Not merged to `main`.
> This API is **not mainnet-ready or production-ready**; see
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

## Ownership invariants (Phase 05)

- Every publicly created Community has exactly one initial
  administrator: the authenticated creator.
- The administrator's Member record belongs to that Community; the
  Membership is `active` at creation; the RoleDefinition and
  RoleAssignment are scoped to the same Community via the existing
  compound foreign keys.
- Administrative permissions are the explicit MVP vocabulary persisted
  on the `owner` RoleDefinition — no wildcards, no role-name matching.
- Ownership cannot be changed through Community metadata updates.
- **Not yet enforced** (requires future phases): preventing removal of
  the final administrator, ownership transfer, role management,
  community deletion. Future member/role endpoints must preserve these
  invariants.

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
