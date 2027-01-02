<p align="center">
  <img src="./logo/logo.png" alt="GuildPass Core Logo" width="220" />
</p>

<h1 align="center">GuildPass Core</h1>

<p align="center">
  <strong>Open infrastructure for programmable membership, access control, governance, contributions, rewards, and Stellar-native communities.</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/TypeScript-5.x-3178C6?logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/Node.js-24+-339933?logo=node.js&logoColor=white" alt="Node.js" />
  <img src="https://img.shields.io/badge/Stellar-Soroban-7C3AED" alt="Stellar Soroban" />
  <img src="https://img.shields.io/badge/PostgreSQL-15-4169E1?logo=postgresql&logoColor=white" alt="PostgreSQL" />
  <img src="https://img.shields.io/badge/Redis-7-DC382D?logo=redis&logoColor=white" alt="Redis" />
  <img src="https://img.shields.io/badge/License-MIT-blue" alt="MIT License" />
</p>

---

## What is GuildPass Core?

GuildPass Core is the backend and domain layer of the GuildPass ecosystem.

GuildPass is designed for communities that need more than a simple list of members. It provides infrastructure for:

- membership;
- roles;
- access control;
- governance;
- contribution tracking;
- rewards;
- auditability;
- Stellar and Soroban integration.

GuildPass Core contains the logic and services that make those capabilities possible.

A GuildPass-powered application should be able to ask questions such as:

- Is this person an active member?
- Has their membership expired or been suspended?
- What roles do they hold?
- Are they allowed to access a protected resource?
- What contributions have they made?
- What rewards are they eligible for?
- What governance rules apply?
- How should membership interact with Stellar and Soroban?

GuildPass Core is the system responsible for answering those questions.

---

# For Non-Technical Readers

GuildPass Core can be thought of as the **engine behind a community platform**.

A community application might show:

- member profiles;
- private spaces;
- contributor badges;
- governance proposals;
- rewards;
- wallet-based membership.

The application itself does not need to contain all the logic for deciding who is allowed to do what.

Instead:

```text
Application
    │
    ▼
GuildPass Core
    │
    ├── Membership
    ├── Roles
    ├── Access decisions
    ├── Governance
    ├── Contributions
    ├── Rewards
    └── Stellar / Soroban
```

GuildPass Core provides the reusable infrastructure underneath those features.

---

# GuildPass Core V2

The current repository contains **GuildPass Core V2**, a ground-up rebuild of the original Core implementation.

The previous version had accumulated a large amount of functionality and migration history. V2 was created to establish a cleaner and more maintainable foundation.

The rebuild focuses on:

- smaller, well-defined modules;
- strict TypeScript;
- reproducible database migrations;
- deterministic domain logic;
- clear separation between business rules and infrastructure;
- Stellar-first blockchain support;
- Soroban smart contracts;
- safer CI and contributor workflows;
- independently testable components.

The original implementation remains preserved in Git history and the repository's archived pre-rebuild references.

---

# Current Status

> GuildPass Core V2 is under active development.

What exists today, verified against the repository:

- pnpm workspace configuration and TypeScript monorepo setup;
- `packages/shared-types` domain type contracts;
- 30+ standalone, independently tested utility packages (rule evaluators,
  permission engines, Stellar address/memo/network helpers, idempotency,
  rate limiting, audit-chain primitives, governance calculation primitives,
  etc.). These are **implemented but not yet wired into application
  services**;
- a Fastify API (`apps/api`) exposing operational endpoints
  (`GET /health`, `GET /ready`), SEP-10 wallet authentication
  (`GET/POST /auth`, `GET /auth/me`) and the versioned Community HTTP
  API (`/v1/communities` — create, authorised list/get/update plus the
  Phase 06 administration surface: members, memberships, roles and role
  assignments);
- a consistent application error contract and central Fastify error
  handler, plus a generated OpenAPI contract at `GET /openapi.json`;
- the **Community domain** implemented as application services:
  validation, repository interfaces, Prisma/PostgreSQL adapters,
  `CommunityService` (create, get-by-id, get-by-slug, bounded cursor
  pagination, update), atomic ownership bootstrap
  (`CommunityCreationService`) and authorised access
  (`CommunityAccessService`) — exposed over `/v1/communities`;
- the **administration domain** (`modules/administration/`):
  `MemberService` (administrator-controlled onboarding, member
  list/get, membership lifecycle transitions), `RoleService` (role
  CRUD, assignment/unassignment) with a strict membership FSM, the
  no-escalation privilege-granting rule and transactional
  last-effective-administrator protection — exposed under
  `/v1/communities/{id}/{members,roles}`;
- SEP-10 Stellar wallet authentication with persistent single-use
  challenges, JWT sessions, wallet identity persistence, and
  community-scoped authorisation enforced at the database level;
- a Prisma schema and initial migration for Community, Wallet, Member,
  Membership, RoleDefinition, RoleAssignment and AuthChallenge;
- PostgreSQL and Redis local infrastructure via Docker Compose
  (Redis is provisioned but not yet consumed by application code);
- unit tests plus real-PostgreSQL integration suites (run in CI against
  a disposable database);
- CI validation including Prisma client generation, schema validation,
  migrations and integration tests.

What does **not** exist yet: Passes/Access endpoints, pass issuance,
access evaluation wiring, ownership transfer, community deletion,
public self-registration or invitation flows, Redis usage, and Soroban
contracts. The Community and administration HTTP APIs exist on the
implementation branch but must not be considered production-ready until
later hardening phases.

Additional functionality is being added through scoped contributor issues.

---

# Architecture

GuildPass Core V2 follows a modular monorepo structure. The intended
dependency direction for the API is:

```text
HTTP routes  →  application/domain services  →  repository interfaces
                                                 ↓
                                        infrastructure adapters
                                                 ↓
                                        PostgreSQL / Prisma
```

The HTTP layer must not implement business rules; domain services must not
depend on Fastify request/response objects; repository interfaces must not
expose Prisma-specific types.

Actual current structure:

```text
guildpass-core/
│
├── apps/
│   └── api/
│       └── GuildPass HTTP API (@guildpass/api)
│           ├── src/app.ts               # Fastify app composition + DI
│           ├── src/index.ts             # bootstrap + graceful shutdown
│           ├── src/config.ts            # zod-validated environment config
│           ├── src/errors/              # AppError contract + error handler
│           ├── src/routes/              # HTTP routes (/health, /ready)
│           ├── src/plugins/             # Fastify plugins (correlation ID)
│           ├── src/modules/
│           │   └── communities/         # Community domain: contracts,
│           │                             # validation, pagination,
│           │                             # repository interface, service
│           ├── src/infrastructure/
│           │   └── database/            # Prisma client, readiness probe,
│           │                             # Prisma repository adapters
│           ├── src/container.ts         # service composition root
│           ├── src/types/               # Fastify type augmentations
│           └── prisma/                  # schema + migrations
│
├── packages/
│   ├── shared-types/             # Shared domain contracts
│   └── <utility packages>/       # Standalone, tested primitives:
│                                 # eligibility-rules, permission-expression,
│                                 # permission-inheritance, policy-explanation,
│                                 # capability-token, time-window,
│                                 # contribution-normalisation, quorum-engine,
│                                 # voting-power-snapshot, delegation-graph,
│                                 # audit-chain, canonical-json, cursor-codec,
│                                 # event-deduplication, idempotency,
│                                 # lease-manager, async-task-pool,
│                                 # circuit-breaker, retry-policy, rate-limit,
│                                 # nonce-manager, merkle-tree, exact-amount,
│                                 # resource-id, payload-migrations,
│                                 # version-constraints, webhook-verification,
│                                 # log-redaction, priority-queue,
│                                 # stellar-utils, stellar-asset,
│                                 # stellar-memo, stellar-network-config
│
├── docs/
├── logo/
├── docker-compose.yml
├── pnpm-workspace.yaml
├── tsconfig.base.json
├── package.json
├── .env.example
└── README.md
```

Domain modules are added under `apps/api/src/modules/` as their
implementations land — `communities/` is the first — and Soroban contracts
under `contracts/` when the blockchain work begins. Each module follows
the same boundary pattern: domain contracts and services depend on
repository interfaces only; Prisma details stay inside
`infrastructure/database/` adapters.

---

# Community Domain

`Community` is the canonical internal entity (Prisma model `Community`,
domain type `@guildpass/shared-types` `Community`). **"Guild" is a
product-facing alias** for Community in frontend/SDK terminology — it is
not a separate entity and has no dedicated model.

## Public HTTP API

`/v1/communities` is the first versioned business API. All endpoints
require a SEP-10 bearer token; Community creation atomically bootstraps
the creator as initial administrator; listing/get/update are scoped to
communities where the caller holds the required permission, with 404
resource concealment. The full contract — including error codes,
pagination, ownership invariants and rate-limit caveats — is documented
in [`docs/community-api.md`](docs/community-api.md), and the
machine-readable OpenAPI document is served at `GET /openapi.json`.

The Phase 07 **Pass lifecycle** adds community-scoped PassDefinitions
and issued off-chain Passes — issuance, suspension/resumption,
terminal revocation, derived validity (including membership
interaction) and holder self-service at `/v1/me/passes`. See
[`docs/pass-api.md`](docs/pass-api.md).

## Implemented operations (internal services)

`CommunityService` (`apps/api/src/modules/communities/`) supports:

- `create({ name, slug })` — both fields required; slug must already be
  canonical (lowercase `a-z0-9` segments joined by single hyphens,
  3–48 chars). Slugs are **explicitly supplied**, never auto-generated;
  uniqueness is enforced by the PostgreSQL `slug @unique` constraint and
  violations surface as `CONFLICT` — concurrent duplicate creates cannot
  both succeed.
- `getById(id)` / `getBySlug(slug)` — `RESOURCE_NOT_FOUND` when absent.
- `list({ cursor?, limit? })` — bounded keyset pagination ordered by
  `(createdAt, id)`; default page size 20, maximum 100; opaque
  base64url cursor (unsigned — cursors are positions, not a security
  boundary). Rows inserted before the cursor position won't appear on
  later pages; rows inserted after it may.
- `update(id, { name?, slug? })` — at least one mutable field required;
  `id`, `createdAt`, `updatedAt` are immutable; empty updates and unknown
  fields are rejected with `VALIDATION_FAILED`.

Name rules: string, trimmed, 1–100 Unicode code points, no control
characters.

> **Important**: `CommunityService.create` performs **no** ownership
> bootstrap — it only writes the Community row. The public
> `POST /v1/communities` path uses `CommunityCreationService`, which
> atomically creates the Community plus Member, Membership, owner
> RoleDefinition and RoleAssignment in one transaction. Future public
> routes must not bypass the bootstrap operation.

## Persistence

`PrismaCommunityRepository` maps Prisma records to domain entities,
translates P2002 slug violations to `CONFLICT` and P2025 to not-found.
There are no pre-check-then-insert races: uniqueness is the database's
job. No deletion is implemented (requires a lifecycle decision covering
memberships, roles and audit history).

## Testing

- **Unit tests** (`community.service.test.ts`, 25 tests) use an in-memory
  fake repository — they verify service/validation/pagination logic, not
  PostgreSQL behaviour.
- **Integration tests** (`community.repository.integration.test.ts`)
  run against a real disposable PostgreSQL database: migrations via
  `prisma migrate deploy`, CRUD persistence, DB-level slug uniqueness,
  concurrent-create conflict, pagination over persisted rows, and
  disconnect/reconnect durability.

To run the integration suite locally, point `DATABASE_URL_TEST` at a
throwaway database whose name contains `test` (see `.env.example`).
Without it the suite reports an explicit skip — it never counts as
passing. CI provides a `postgres:15` service and executes the suite on
Node.js 24.

---

# Core Concepts

## Communities

A community is the main organisational boundary in GuildPass.

A community can define its own:

- members;
- roles;
- governance rules;
- resources;
- access policies;
- contribution models;
- rewards.

---

## Membership

Membership represents the relationship between a person or wallet and a GuildPass community.

Current membership states include:

```text
active
expired
suspended
```

Membership logic is expected to support:

- creation;
- expiry;
- suspension;
- restoration;
- eligibility checks;
- future on-chain representation.

---

## Roles

Roles represent permissions or responsibilities inside a community.

Built-in role concepts include:

```text
admin
member
contributor
```

GuildPass is also designed to support community-defined roles.

---

## Access Control

GuildPass Core is designed around explicit access decisions.

A decision can return more than a simple boolean.

Example:

```ts
interface AccessDecision {
  allowed: boolean;
  code: AccessDecisionCode;
  reasons: string[];
}
```

Possible decision codes include:

```text
ALLOW
NOT_MEMBER
MEMBERSHIP_EXPIRED
MEMBERSHIP_SUSPENDED
INSUFFICIENT_ROLE
DENY
```

This makes access behaviour easier to:

- test;
- audit;
- debug;
- expose through APIs;
- reuse across applications.

---

## Governance

GuildPass governance functionality is intended to provide reusable logic for:

- rules;
- voting;
- quorum;
- delegation;
- eligibility;
- proposal constraints;
- constitutional requirements.

Governance calculations should remain deterministic and testable independently of API routes.

---

## Contributions

The contribution system is intended to help communities evaluate meaningful participation.

Examples may include:

- contribution scores;
- activity metrics;
- completed tasks;
- participation thresholds;
- contributor progression.

---

## Rewards

GuildPass rewards may be derived from:

- contribution activity;
- participation;
- governance outcomes;
- community-defined rules.

Potential outcomes include:

- badges;
- recognition;
- role progression;
- reward allocations.

---

# Stellar and Soroban

GuildPass Core V2 is Stellar-first.

Current blockchain-related implementation consists of **validation and
configuration utilities only**:

- `packages/stellar-utils` — Stellar StrKey address validation;
- `packages/stellar-asset` — Stellar asset canonicalisation;
- `packages/stellar-memo` — Stellar memo validation;
- `packages/stellar-network-config` — testnet/public/custom network
  configuration parsing.

There is **no** `@stellar/stellar-sdk` dependency, no transaction
submission, no wallet signature verification, and **no Soroban contracts**
in the current tree. The previous EVM-oriented architecture is not the
default direction for V2, and EVM dependencies must not be reintroduced.

Blockchain logic should remain clearly separated from the rest of the
application.

Conceptually:

```text
GuildPass API
      │
      ├──────────────┐
      │              │
      ▼              ▼
PostgreSQL        Soroban
      │           Contracts
      │              │
      └──────┬───────┘
             │
             ▼
       GuildPass State
```

---

# Technology Stack

## Backend

- Node.js 24+
- TypeScript
- Fastify
- Zod

## Package Management

- pnpm
- pnpm workspaces

## Data

- PostgreSQL 15
- Prisma
- Redis 7

## Blockchain

- Stellar
- Soroban
- Rust

## Tooling

- Docker
- Docker Compose
- GitHub Actions

---

# Prerequisites

Install:

- Git
- Node.js 24 or newer
- pnpm 11.x
- Docker
- Docker Compose
- Rust and Stellar tooling when working on Soroban contracts

Check Node:

```bash
node --version
```

Check pnpm:

```bash
pnpm --version
```

The repository currently uses:

```text
pnpm 11.16.0
```

---

# Getting Started

## 1. Fork the repository

Fork:

```text
Adamantine-guild/guildpass-core
```

---

## 2. Clone your fork

```bash
git clone https://github.com/<YOUR_USERNAME>/guildpass-core.git
cd guildpass-core
```

---

## 3. Add the upstream repository

```bash
git remote add upstream https://github.com/Adamantine-guild/guildpass-core.git
```

Verify:

```bash
git remote -v
```

---

## 4. Install dependencies

```bash
pnpm install
```

For CI-style reproducibility:

```bash
pnpm install --frozen-lockfile
```

If pnpm asks you to approve expected dependency build scripts:

```bash
pnpm approve-builds
```

---

# Environment Configuration

Create your local environment file:

```bash
cp .env.example .env
```

The local defaults are:

```env
NODE_ENV=development
PORT=3000

DATABASE_URL=postgresql://postgres:postgres@localhost:5432/guildpass
DIRECT_URL=postgresql://postgres:postgres@localhost:5432/guildpass

REDIS_URL=redis://localhost:6379
```

Do not commit `.env`.

---

# Start Local Infrastructure

GuildPass Core uses Docker Compose for PostgreSQL and Redis.

Start:

```bash
docker compose up -d
```

Check:

```bash
docker compose ps
```

Expected local services:

```text
PostgreSQL : 5432
Redis      : 6379
```

Stop:

```bash
docker compose down
```

To remove local volumes as well:

```bash
docker compose down -v
```

Use the volume-removal command carefully because it deletes local database data.

---

# Run the API

Start development mode:

```bash
pnpm dev
```

or:

```bash
pnpm --filter @guildpass/api dev
```

Default API address:

```text
http://localhost:3000
```

---

# Operational Endpoints

The API exposes two operational endpoints.

## Liveness

```http
GET /health
```

Always returns `200` while the process is serving, even if dependencies
are down — it performs no infrastructure checks.

```bash
curl http://localhost:3000/health
```

```json
{
  "status": "ok",
  "service": "guildpass-core-api"
}
```

## Readiness

```http
GET /ready
```

Returns `200` only when required infrastructure (currently PostgreSQL) is
reachable within a bounded timeout; `503` otherwise. Redis is not checked —
it is not yet an application dependency.

```json
{ "status": "ready" }
```

When infrastructure is unavailable:

```json
{
  "error": {
    "code": "SERVICE_UNAVAILABLE",
    "message": "Required infrastructure is unavailable.",
    "correlationId": "..."
  }
}
```

Both endpoints return an `x-correlation-id` response header. Clients may
supply their own via the `x-correlation-id` request header; unsafe or
overlong values are replaced with a generated UUID.

---

# Error Contract

All API errors use a consistent JSON envelope:

```json
{
  "error": {
    "code": "RESOURCE_NOT_FOUND",
    "message": "The requested resource was not found.",
    "correlationId": "request-correlation-id"
  }
}
```

`code` is a stable, machine-readable value consumed by guildpass-sdk.
Current codes:

| Code | HTTP status |
|---|---|
| `VALIDATION_FAILED` | 400 |
| `AUTHENTICATION_REQUIRED` | 401 |
| `PERMISSION_DENIED` | 403 |
| `RESOURCE_NOT_FOUND` | 404 |
| `CONFLICT` | 409 |
| `SERVICE_UNAVAILABLE` | 503 |
| `INTERNAL_ERROR` | 500 |

Unexpected exceptions always return `INTERNAL_ERROR` with a generic
message; stack traces, SQL, connection strings and secrets are never
exposed. The contract is implemented in `apps/api/src/errors/` and is
framework-independent at the domain layer (`AppError`).

---

# Development Commands

## Typecheck

```bash
pnpm typecheck
```

---

## Build

```bash
pnpm build
```

---

## Test

```bash
pnpm test
```

---

## Start development server

```bash
pnpm dev
```

---

# Database

GuildPass Core V2 uses PostgreSQL as its primary relational datastore.

The V2 database approach is designed around:

- a coherent Prisma schema;
- reproducible migrations;
- fresh-database compatibility;
- explicit constraints;
- predictable relations;
- CI migration verification.

The intended development flow is:

```text
install dependencies
        ↓
generate Prisma client      (pnpm db:generate)
        ↓
start PostgreSQL
        ↓
apply migrations             (pnpm db:migrate)
        ↓
typecheck / build / test
```

Prisma client generation is required before running the API or tests:

```bash
pnpm db:generate
```

Validate the schema without touching a database:

```bash
cd apps/api
DATABASE_URL=postgresql://user:pass@localhost:5432/db \
DIRECT_URL=postgresql://user:pass@localhost:5432/db \
pnpm exec prisma validate
```

Database migrations should work against a fresh database without requiring manual repair.

---

# Redis

Redis is provisioned locally via `docker-compose.yml` and `REDIS_URL` is
parsed by the API configuration, but **no Redis client exists yet** —
nothing in the application connects to it.

When introduced, Redis is intended for infrastructure concerns such as
caching, rate limiting and distributed idempotency. It must not become the
authoritative source of GuildPass domain state.

---

# Shared Types

Shared domain contracts live under:

```text
packages/shared-types
```

The package is exposed internally as:

```text
@guildpass/shared-types
```

Examples include:

```ts
export interface Community {
  id: string;
  name: string;
  slug: string;
  createdAt: Date;
}
```

and:

```ts
export interface AccessDecision {
  allowed: boolean;
  code: AccessDecisionCode;
  reasons: string[];
}
```

Shared types should remain free of unnecessary infrastructure dependencies.

---

# Design Principles

## 1. Domain logic should be explicit

Business rules should not be hidden inside:

- controllers;
- database queries;
- route handlers;
- middleware.

---

## 2. Keep modules independently testable

A policy calculator should be testable without starting a database.

A governance calculation should not require the API server.

A Stellar parser should not require a network request.

---

## 3. Prefer deterministic behaviour

Given the same inputs and state, domain logic should return the same result.

---

## 4. Keep infrastructure separate from business rules

Fastify, PostgreSQL, Redis, and Soroban are infrastructure.

GuildPass domain behaviour should remain understandable without them.

---

## 5. Avoid rebuilding V1 accidentally

Core V2 is intentionally smaller.

Do not recreate old architecture unless there is a specific approved requirement.

---

## 6. Migrations must be reproducible

Database migrations must work on a fresh database.

Local database history should never be required for a migration to succeed.

---

## 7. Tests are part of the implementation

New logic should include relevant tests.

Bug fixes should preferably include regression tests.

---

# Continuous Integration

GuildPass Core uses GitHub Actions to validate pull requests.

The Core pipeline performs:

```text
Install dependencies (frozen lockfile)
        ↓
Generate Prisma Client
        ↓
Validate Prisma schema (offline, dummy URLs)
        ↓
Typecheck
        ↓
Build
        ↓
Test
```

The required job is:

```text
Build and Test
```

Pull requests are not eligible for automatic merging until this check passes.

---

# PR Automation

GuildPass repositories use central PR automation maintained by Adamantine Guild.

The automation can:

- inspect CI checks;
- detect pending workflows;
- detect failed checks;
- detect merge conflicts;
- comment on blocked pull requests;
- approve eligible external-contributor workflows;
- merge eligible pull requests.

For `guildpass-core`, the required CI check must exist and succeed before auto-merge is allowed.

The flow is:

```text
Contributor opens PR
        │
        ├──────────────┐
        │              │
        ▼              ▼
     Core CI      PR Automation
        │              │
        ▼              │
  Build and Test       │
        │              │
        └──────┬───────┘
               │
               ▼
       Evaluate PR state
               │
      ┌────────┼────────┐
      │        │        │
    Failed   Pending   Passed
      │        │        │
      ▼        ▼        ▼
    Block     Wait     Merge
```

---

# Contributing

Contributions are welcome.

Before contributing, read:

```text
CONTRIBUTING.md
CODE_OF_CONDUCT.md
SECURITY.md
```

---

# Contributor Workflow

## Sync your fork

```bash
git checkout main
git fetch upstream
git pull upstream main
git push origin main
```

---

## Create a feature branch

Do not work directly on `main`.

Example:

```bash
git checkout -b feat/stellar-address-validation
```

Recommended prefixes:

```text
feat/
fix/
test/
docs/
refactor/
chore/
ci/
```

---

## Work on one issue

Contributor issues are intentionally scoped so multiple contributors can work concurrently.

Do not make your issue depend on another open issue unless the issue explicitly says so.

---

## Validate your work

Before opening a PR:

```bash
pnpm install --frozen-lockfile
pnpm db:generate
pnpm typecheck
pnpm build
pnpm test
```

---

## Open a pull request

Reference the issue:

```text
Closes #123
```

Your PR should explain:

- what changed;
- why;
- how it works;
- what tests were added;
- any important design decisions.

---

# Contributor Issues

GuildPass Core contributor issues may include labels such as:

```text
Third Campaign
advanced
expert
backend
database
stellar
soroban
policy
governance
membership
roles
testing
security
performance
```

Issues should be treated as the source of truth for implementation scope.

Avoid expanding a contribution far beyond the issue acceptance criteria.

---

# Commit Messages

Use clear scoped commit messages.

Recommended format:

```text
type(scope): description
```

Examples:

```text
feat(policy): add deterministic rule evaluator
feat(stellar): validate Stellar account IDs
fix(api): reject malformed request metadata
test(governance): cover quorum boundary cases
docs(core): update contributor setup
```

---

# Security

Never commit:

- private keys;
- Stellar secret keys;
- seed phrases;
- API tokens;
- database passwords;
- production credentials;
- `.env` files containing secrets.

Security vulnerabilities should not be disclosed through public GitHub issues.

Follow:

```text
SECURITY.md
```

for responsible disclosure instructions.

---

# Repository History

GuildPass Core V2 is a rebuild, not a deletion of the original project.

The pre-rebuild implementation remains available through Git history and preserved archive references.

Contributors should build against the current `main` branch and current V2 architecture unless an issue explicitly says otherwise.

---

# Documentation

Architecture and implementation documentation belongs under:

```text
docs/
```

Documentation should be updated when a change materially affects:

- architecture;
- APIs;
- data models;
- contributor setup;
- CI;
- Stellar integration;
- Soroban contracts.

---

# Licence

GuildPass Core is distributed under the MIT License.

See:

```text
LICENSE
```

for the complete terms.

---

# Adamantine Guild

GuildPass is developed as part of the Adamantine Guild open-source ecosystem.

### GuildPass Core

```text
https://github.com/Adamantine-guild/guildpass-core
```

### Adamantine Guild

```text
https://github.com/Adamantine-guild
```

---

<p align="center">
  <img src="./logo/logo.png" alt="GuildPass Core Logo" width="110" />
</p>

<p align="center">
  <strong>GuildPass Core</strong><br />
  Infrastructure for programmable communities.
</p>