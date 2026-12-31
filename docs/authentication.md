# Authentication and Identity in GuildPass Core V2

GuildPass Core V2 separates **identity**, **authentication**, and **authorization**.

These concepts are related, but they are not interchangeable:

```text
Identity
  │
  └── Who is this actor?

Authentication
  │
  └── Can they prove control of that identity?

Authorization
  │
  └── What are they allowed to do?
```

Keeping these concerns separate makes the system easier to reason about, test, and secure.

---

# 1. Current Direction

GuildPass Core V2 is **Stellar-first**.

The legacy V1 authentication assumptions around:

- SIWE;
- EIP-712;
- EVM wallets;
- Ethereum-specific signature flows;

should not be treated as the default architecture for V2.

Any EVM authentication support would require an explicit future architectural decision.

The current direction is to build authentication around GuildPass identities and Stellar-compatible ownership proofs where required.

---

# 2. Identity Model

GuildPass may recognise identities such as:

- application users;
- members;
- Stellar accounts;
- service identities;
- future delegated or machine identities.

Identity alone does not prove ownership.

For example:

```text
GA123...
```

is only an identifier.

It does not prove that the current caller controls the corresponding Stellar account.

---

# 3. Authentication Model

Authentication should establish that a caller controls or possesses a trusted credential associated with an identity.

Potential authentication mechanisms may include:

- wallet-signature challenges;
- short-lived application sessions;
- service tokens;
- signed capability tokens;
- API keys for trusted machine integrations.

Not every mechanism needs to exist immediately.

V2 should add them incrementally, with explicit security boundaries.

---

# 4. Authorization Comes After Authentication

Authentication should not directly decide access.

A caller can be authenticated and still be denied.

For example:

```text
Authenticated Stellar account
        │
        ▼
Resolve GuildPass membership
        │
        ▼
Resolve roles / permissions
        │
        ▼
Policy engine
        │
        ▼
AccessDecision
```

This keeps authentication separate from GuildPass authorization logic.

---

# 5. Wallet-Based Authentication

A future wallet authentication flow should use a challenge-response pattern.

Conceptually:

```text
Client requests challenge
        │
        ▼
Server issues one-time nonce
        │
        ▼
Client signs challenge
        │
        ▼
Server verifies signature
        │
        ▼
Nonce is consumed
        │
        ▼
Authenticated identity established
```

The challenge must be single-use and time-bounded.

---

# 6. Nonce Requirements

Authentication nonces should:

- be generated using cryptographically secure randomness;
- contain sufficient entropy;
- expire after a short period;
- be single-use;
- be bound to the intended authentication context;
- resist replay;
- be invalidated after successful consumption.

Avoid predictable values such as:

```text
timestamp
incrementing counter
user ID alone
```

as authentication nonces.

---

# 7. Replay Protection

Replay protection is critical for signed authentication flows.

A valid signature should not remain usable indefinitely.

A secure flow should bind the signature to values such as:

- nonce;
- account identifier;
- intended domain;
- issued time;
- expiration time;
- network;
- purpose.

Example conceptual challenge:

```text
GuildPass Authentication

Account: GA...
Network: Stellar Public Network
Nonce: 9f4c...
Issued At: 2026-08-27T10:00:00Z
Expires At: 2026-08-27T10:05:00Z
Purpose: login
```

The exact canonical message format must be documented before production use.

---

# 8. Canonical Signing Payloads

Signed payloads must be deterministic.

Do not construct signature payloads from loosely ordered JSON without canonicalisation.

The same logical authentication request must produce exactly the same bytes for signing and verification.

Canonicalisation should define:

- field ordering;
- encoding;
- newline handling;
- whitespace;
- timestamps;
- network identifiers;
- nonce representation.

---

# 9. Stellar Signature Verification

Stellar account ownership verification should use proper cryptographic verification.

Do not treat a valid Stellar address as proof of control.

Verification should include:

- valid StrKey parsing;
- supported account type;
- valid public key;
- signature verification against the exact challenge bytes;
- nonce validation;
- expiry validation.

No network request should be required merely to validate a standard account signature if all required key material is already present.

---

# 10. Network Binding

Authentication should be bound to the expected Stellar network where relevant.

For example:

```text
testnet
public
custom
```

A signature intended for one network should not automatically be accepted for another if the challenge includes network context.

This prevents ambiguous cross-environment authentication.

---

# 11. Domain Binding

Signed authentication challenges should include a clear domain or service identifier.

This reduces the risk of a valid signature created for one service being replayed against another.

For example:

```text
Domain: api.guildpass.example
```

The exact domain-binding strategy should be documented when wallet authentication is implemented.

---

# 12. Session Authentication

If GuildPass introduces sessions, sessions should be separate from wallet signatures.

A typical flow is:

```text
Wallet proof
    │
    ▼
Authentication succeeds
    │
    ▼
Short-lived session issued
    │
    ▼
Application uses session
```

This avoids requiring a wallet signature for every request.

---

# 13. Session Requirements

A future session mechanism should define:

- creation;
- expiration;
- renewal;
- invalidation;
- replay behaviour;
- rotation;
- logout semantics;
- multi-device behaviour.

Sessions should be short-lived enough to reduce exposure while remaining usable.

---

# 14. Session Identifiers

Session IDs must:

- be unpredictable;
- come from cryptographically secure randomness;
- not encode secrets unnecessarily;
- not expose internal database IDs directly if avoidable.

---

# 15. Token-Based Authentication

If signed tokens are introduced, they should have explicit:

- subject;
- audience;
- issued time;
- expiration;
- version;
- scopes or capabilities;
- nonce or unique identifier where needed.

Tokens should never be treated as valid solely because they decode successfully.

Signature verification is mandatory.

---

# 16. Capability Tokens

Capability tokens may be useful for short-lived internal authorization between trusted components.

They are not automatically a replacement for user authentication.

A capability token should answer:

```text
What may this caller do?
```

rather than:

```text
Who is this human user?
```

Those concerns should remain separate.

---

# 17. API Keys

API keys may be appropriate for machine-to-machine integrations.

If introduced, API keys should:

- be generated securely;
- be stored hashed where possible;
- support rotation;
- support revocation;
- be scoped;
- avoid appearing in logs;
- use constant-time comparison where applicable.

---

# 18. Secret Handling

Authentication code must never log:

- raw private keys;
- Stellar secret seeds;
- signing secrets;
- API keys;
- access tokens;
- refresh tokens;
- session secrets.

Diagnostic logs may use non-reversible fingerprints where useful, but should not expose the original value.

---

# 19. Header Handling

If authentication credentials are supplied through headers, header processing should:

- validate names and values;
- reject newline injection;
- handle casing consistently;
- avoid copying authentication headers into generic logs;
- prevent accidental override of protected headers.

---

# 20. Error Handling

Authentication errors should be structured.

Prefer machine-readable codes such as:

```text
INVALID_SIGNATURE
EXPIRED_CHALLENGE
UNKNOWN_NONCE
NONCE_ALREADY_USED
INVALID_ACCOUNT
NETWORK_MISMATCH
SESSION_EXPIRED
UNAUTHENTICATED
```

Do not expose sensitive cryptographic or internal details in public error messages.

---

# 21. Authentication vs Membership

A caller can be authenticated without being a GuildPass member.

For example:

```text
Valid Stellar account
        │
        ▼
Authentication succeeds
        │
        ▼
No membership found
        │
        ▼
Access denied
```

This is expected behaviour.

Authentication proves identity.

Membership determines community relationship.

---

# 22. Authentication vs Roles

Authentication should not assign roles.

Roles should come from GuildPass domain state.

Avoid logic such as:

```text
wallet authenticated
→ automatically admin
```

unless explicitly configured through a secure administrative mechanism.

---

# 23. Authentication vs Policy

The policy engine should receive already-resolved identity and domain state.

For example:

```text
Authentication layer
        │
        ▼
Authenticated actor
        │
        ▼
Application service
        │
        ▼
Membership + roles + resource
        │
        ▼
Policy engine
```

The policy engine should not verify wallet signatures itself.

---

# 24. Authentication Boundary

The trust boundary can be visualised as:

```text
Untrusted client
      │
      ▼
Authentication validation
      │
      ▼
Authenticated identity
      │
      ▼
Application logic
      │
      ▼
Authorization
```

Data should not be treated as trusted simply because it originated from an authenticated caller.

Input validation still applies.

---

# 25. Input Validation

Authentication endpoints should validate:

- account IDs;
- signatures;
- nonces;
- timestamps;
- challenge versions;
- network identifiers;
- domains;
- token structure.

Malformed inputs should fail safely.

---

# 26. Timing Attacks

Where authentication involves comparing secret-derived values, use timing-safe comparison where practical.

Examples include:

- HMAC signatures;
- opaque token signatures;
- secret fingerprints;
- API-key hashes.

Do not use ordinary string equality where timing resistance is required.

---

# 27. Expiration Handling

Authentication artifacts should use explicit UTC timestamps.

Avoid ambiguous local-time parsing.

Prefer:

```text
issuedAt
expiresAt
```

rather than only:

```text
ttl
```

when auditability matters.

---

# 28. Clock Skew

Where signed timestamps are used, allow only a small documented clock-skew tolerance.

Do not accept arbitrarily future-dated challenges or tokens.

---

# 29. Rate Limiting

Authentication endpoints are good candidates for rate limiting.

Examples include:

- challenge issuance;
- signature verification;
- token exchange;
- API-key validation.

Rate limiting should not become the sole security control, but it can reduce abuse.

---

# 30. Audit Events

Security-relevant authentication actions may be auditable.

Examples:

```text
AuthenticationSucceeded
AuthenticationFailed
SessionIssued
SessionRevoked
ApiKeyRotated
```

Audit events must not contain raw secrets.

---

# 31. Database Storage

If authentication state is persisted, store only what is necessary.

Examples may include:

- hashed credentials;
- session metadata;
- nonce status;
- expiry timestamps;
- revocation state.

Avoid storing raw secrets when verification can be performed against a hash.

---

# 32. Redis Use

Redis may be useful for:

- short-lived nonce state;
- rate limiting;
- temporary session metadata;
- replay protection.

Critical authentication behaviour should still have explicit failure semantics if Redis becomes unavailable.

---

# 33. Failure Modes

Authentication systems should define behaviour when dependencies fail.

For example:

```text
Redis unavailable
Database unavailable
Clock invalid
Malformed signature
Unknown account type
```

Fail closed for security-sensitive authentication decisions unless there is a clearly documented alternative.

---

# 34. Testing Requirements

Authentication-related tests should cover:

- valid proof;
- invalid signature;
- wrong account;
- wrong network;
- expired challenge;
- future-dated challenge;
- reused nonce;
- malformed nonce;
- malformed account;
- malformed signature;
- concurrent nonce consumption;
- replay attempts.

---

# 35. Concurrency

Nonce consumption and session state changes must be safe under concurrency.

Avoid:

```text
check nonce exists
then later mark used
```

if two requests can race.

The consume operation should be atomic.

---

# 36. Browser and Client Considerations

Authentication payloads should be compatible with SDK consumers.

Avoid requiring server-only constructs in payload formats.

The SDK may eventually help:

- request challenges;
- construct canonical signing payloads;
- submit signatures;
- manage session tokens.

The SDK should never request or handle a user's Stellar secret seed directly.

Signing should remain in the user's wallet or trusted signer.

---

# 37. Smart Contract Authentication

Soroban authorization is separate from HTTP authentication.

A Soroban contract should enforce its own authorization requirements.

Do not assume that because the backend authenticated a caller, a contract invocation is automatically authorised.

On-chain authorization must remain independently enforceable.

---

# 38. Administrative Authentication

Administrative functionality should use stronger controls than ordinary public access where appropriate.

Examples may include:

- privileged service credentials;
- explicit administrative roles;
- short-lived credentials;
- additional audit requirements.

Avoid hidden administrator bypasses.

---

# 39. Legacy V1 Authentication

V1 authentication mechanisms such as SIWE and EIP-712 are historical context only.

They should not be restored into V2 by default.

If EVM authentication is ever reintroduced, it should be implemented through an explicit architecture decision and isolated from Stellar authentication.

---

# 40. Recommended Authentication Flow

A future Stellar-based GuildPass authentication flow should conceptually look like:

```text
Client
  │
  │ 1. Request challenge
  ▼
GuildPass API
  │
  │ 2. Generate secure nonce
  │
  │ 3. Return canonical challenge
  ▼
Client Wallet
  │
  │ 4. Sign exact challenge bytes
  ▼
GuildPass API
  │
  │ 5. Validate challenge
  │ 6. Verify signature
  │ 7. Atomically consume nonce
  │
  ▼
Authenticated Identity
  │
  │ 8. Resolve membership / roles
  ▼
Authorization
```

---

# 41. Summary

GuildPass Core V2 treats authentication as one part of a larger trust model:

```text
Identity
    +
Proof of control
    =
Authentication

Authentication
    +
Membership
    +
Roles
    +
Policy
    =
Authorization
```

Authentication code should remain:

- explicit;
- replay-resistant;
- deterministic;
- minimally privileged;
- independently testable;
- separate from GuildPass authorization logic.
---

# 42. Implemented Authentication (Phase 04)

The sections above describe design intent. This section documents what is
**actually implemented** in `apps/api` as of Phase 04.

## 42.1 Standard and endpoints

Wallet authentication implements **SEP-10 (Stellar Web Authentication)**.

| Endpoint | Auth | Purpose |
|---|---|---|
| `GET /auth?account=<G...\|M...>` | public | Issue a challenge transaction |
| `POST /auth` body `{"transaction": "<base64 XDR>"}` | public | Verify countersigned challenge, return session JWT |
| `GET /auth/me` | Bearer JWT | Return the resolved principal |
| `GET /health`, `GET /ready` | public | Unchanged operational endpoints |

Optional `GET /auth` parameters: `home_domain` (must equal the configured
`STELLAR_HOME_DOMAIN`), `client_domain` (accepted and ignored — client-domain
verification is not implemented). `memo` is **rejected**: memo-scoped
sub-account separation is not supported.

Challenge response: `{"transaction": "<XDR>", "network_passphrase": "<passphrase>"}`.
Token response: `{"token", "expiresIn", "expiresAt", "wallet": {id, address, network}}`.

## 42.2 Challenge lifecycle

1. `GET /auth` validates the account (`G...` or `M...`), builds a
   sequence-0 transaction signed by the server account with time bounds
   `{min: now, max: now + AUTH_CHALLENGE_TTL_SECONDS}` (default/max 900s),
   a ManageData op `<homeDomain> auth` → 64-byte base64 nonce (48 random
   bytes), and a `web_auth_domain` op when configured. The challenge is
   persisted in `AuthChallenge`.
2. The wallet countersigns and POSTs the envelope XDR.
3. The server parses claims, loads the challenge by nonce, verifies
   binding (account, home domain, network), then **atomically consumes**
   it (`UPDATE ... WHERE consumedAt IS NULL AND expiresAt > now` —
   single-use, safe across API instances).
4. Full structural verification: source = server account, sequence = 0,
   time bounds valid, first op = ManageData `<homeDomain> auth` with the
   stored nonce, all other ops = server-sourced ManageData, no
   `client_domain`, no memo, exactly one valid server signature, and a
   valid client signature.
5. The wallet identity is resolved/created (`Wallet`, keyed by
   `(address, network)`), and a JWT is issued.

Challenges are never submitted to the Stellar network. Expired or
consumed challenges cannot produce sessions; consumption happens before
signature verification so a failed attempt still burns the challenge.

## 42.3 Supported account types and limitations

- **Supported:** `G...` accounts and `M...` muxed accounts. An `M...`
  challenge resolves to the underlying base `G...` wallet identity
  (muxed sub-account separation is a documented MVP limitation).
- **Not supported:** contract accounts (`C...`), claimable balances,
  pre-auth transactions, memo-scoped (`G...:memo`) identities,
  `client_domain` operations, and transaction memos.
- **No Horizon lookups:** account existence, on-chain signer sets and
  threshold weights are not evaluated. Verification requires a valid
  **master-key signature** of the base `G...` account plus the server
  signature. Accounts whose master key has zero weight on-chain are not
  distinguishable — acceptable for the MVP, revisit before mainnet.

## 42.4 Session tokens

- Format: compact JWS, **HS256** (algorithm pinned at verification —
  algorithm-confusion attacks are rejected).
- Claims: `iss` (AUTH_TOKEN_ISSUER), `aud` (AUTH_TOKEN_AUDIENCE), `sub`
  (wallet `G...` address), `jti` (session id), `iat`, `exp`, and a
  `network` claim carrying the Stellar network passphrase.
- Lifetime: `AUTH_TOKEN_TTL_SECONDS`, default 900s, hard max 3600s.
- Verification rejects: malformed tokens, bad signatures, expired
  tokens, wrong issuer/audience, non-HS256 algorithms, missing required
  claims, tokens for another network, and tokens whose wallet no longer
  exists.
- **No community permissions are embedded in tokens.** Authorisation is
  resolved from current database state on every request, so role or
  membership revocation takes effect immediately without waiting for
  token expiry.
- **Revocation:** no refresh tokens and no server-side session store.
  A token is valid until `exp`; it dies early only if the Wallet row is
  deleted. `AUTH_TOKEN_SECRET` rotation invalidates all outstanding
  tokens.

## 42.5 Authenticated request context

`requireAuth` (a Fastify `preHandler`) extracts `Authorization: Bearer
<jwt>`, verifies it via `SessionService`, resolves the `Wallet` row and
attaches an `AuthenticatedPrincipal { walletId, accountAddress, network,
sessionId }` to `request.auth`. Routes opt in explicitly; public
endpoints carry no guard.

## 42.6 Community authorisation

`AuthorisationService.authorize(principal, communityId, permission)`
returns an explicit `AuthorisationDecision` (deny-by-default):

- Permission vocabulary (`modules/authorisation/permissions.ts`):
  `community:read`, `community:update`, `members:read`, `members:manage`,
  `roles:read`, `roles:manage`, `passes:read`, `passes:manage`,
  `access:manage`, `activity:read`.
- Permissions are **persisted data** on `RoleDefinition.permissions
  (text[])` — role names grant nothing implicitly; unknown persisted
  strings grant nothing.
- A member's effective permissions are the union across their
  `RoleAssignment → RoleDefinition` rows **within the target community**.
  `RoleAssignment.communityId` plus compound foreign keys to
  `Member(id, communityId)` and `RoleDefinition(id, communityId)` make
  cross-community role assignment impossible at the database level.
- Gates, in order: community exists → Member record exists → Membership
  exists and `state = 'active'` → `expiresAt` not passed → permission
  held. Deny reasons: `community_not_found`, `not_a_member`,
  `membership_inactive`, `membership_expired`, `unknown_permission`,
  `missing_permission`.

## 42.7 Community ownership bootstrap (Phase 05 design)

Community creation is not yet an endpoint. When implemented it must run
in a **single database transaction**:

1. `Community` row.
2. `Member` row linking creator `Wallet → Community`.
3. `Membership` row, `state='active'`, no expiry.
4. `RoleDefinition` row(s), e.g. `owner` with the full permission set.
5. `RoleAssignment` row with `communityId` = the new community (the
   compound FK guarantees the role belongs to it).

This guarantees no community without an administrator, no partial
creation, and no cross-community assignments. No separate `owner` column
is needed: the `owner` role assignment is the authoritative ownership
record, evaluated by the same authorisation path as every other role.
Unauthorised wallets cannot self-assign because role creation and
assignment only happen inside this transaction, gated by
`community:*` permissions that do not exist before the community does.

## 42.8 Abuse protection

`GET /auth` and `POST /auth` are rate-limited per client IP using the
workspace `@guildpass/rate-limit` sliding-window limiter (defaults:
10 challenges/min, 20 verifications/min). **This is process-local** — it
does not coordinate across API instances; a shared store is required
before multi-instance deployment. Fastify's default 1 MB body limit
bounds request size. Tokens and signed transactions are never logged.

## 42.9 Configuration and secrets

See `.env.example`. The auth group is all-or-nothing: no auth variables
→ no auth surface; any auth variable → the full set must be present and
valid or startup fails closed. `STELLAR_AUTH_SECRET` (Stellar seed,
signs challenges) and `AUTH_TOKEN_SECRET` (JWT HMAC key) are independent
secrets — rotate them separately. Neither is ever logged; config errors
never echo secret values. Testnet and mainnet identities are isolated by
storing the network passphrase as `Wallet.network` and the `network`
JWT claim.

## 42.10 Client authentication sequence

A future frontend/SDK will:

1. `GET /auth?account=<G...>` → receive `{transaction, network_passphrase}`.
2. Verify the transaction (sequence 0, server signature, `<homeDomain> auth`
   op, `web_auth_domain` op) and countersign it with the wallet.
3. `POST /auth {"transaction": "<signed XDR>"}` → receive `{token, ...}`.
4. Send `Authorization: Bearer <token>` on subsequent requests;
   `GET /auth/me` validates the session.

GuildPass does not yet ship an SDK or frontend implementing this flow.
