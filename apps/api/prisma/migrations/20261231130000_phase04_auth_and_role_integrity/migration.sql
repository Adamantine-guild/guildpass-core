-- Phase 04: wallet network-scoped identity, community-scoped role
-- assignment integrity, and persistent SEP-10 auth challenges.
--
-- 1. Wallet identity becomes (address, network) unique so the same
--    Stellar address on testnet and public networks are distinct
--    identities.
-- 2. RoleAssignment gains communityId with compound foreign keys to
--    Member(id, communityId) and RoleDefinition(id, communityId), making
--    cross-community role assignment impossible at the database level.
-- 3. New AuthChallenge table provides persistent, atomically-consumed
--    SEP-10 challenges (replay protection that works across API
--    instances).
--
-- The whole migration runs in a single transaction so a failure leaves
-- the database untouched. A pre-flight check rejects databases that
-- already contain cross-community RoleAssignment rows (permitted by the
-- pre-Phase-04 schema): those rows cannot satisfy both compound foreign
-- keys, and silently deleting or rewriting them is not acceptable. The
-- migration fails loudly with an actionable error instead; an operator
-- must resolve the inconsistent assignments and re-run.

BEGIN;

DO $$
DECLARE
  bad_assignments INTEGER;
BEGIN
  SELECT count(*) INTO bad_assignments
  FROM "RoleAssignment" ra
  JOIN "Member" m ON m."id" = ra."memberId"
  JOIN "RoleDefinition" rd ON rd."id" = ra."roleDefinitionId"
  WHERE m."communityId" <> rd."communityId";

  IF bad_assignments > 0 THEN
    RAISE EXCEPTION
      'Phase 04 migration aborted: % RoleAssignment row(s) assign a RoleDefinition from a different community than the assigned Member. Resolve or remove these cross-community assignments, then re-run the migration.',
      bad_assignments;
  END IF;
END $$;

-- AlterTable: RoleAssignment gains communityId (backfilled below)
ALTER TABLE "RoleAssignment" ADD COLUMN "communityId" TEXT;

-- RoleDefinition gains an explicit permission list. Permissions are
-- data, not naming conventions: a role grants exactly the permissions
-- stored here, so arbitrary role names confer no implicit privileges.
ALTER TABLE "RoleDefinition" ADD COLUMN "permissions" TEXT[] NOT NULL DEFAULT '{}';

-- Backfill communityId from the assigned Member's community before the
-- column is constrained. The pre-flight check guarantees every row's
-- RoleDefinition belongs to that same community.
UPDATE "RoleAssignment" ra
SET "communityId" = m."communityId"
FROM "Member" m
WHERE ra."memberId" = m."id";

ALTER TABLE "RoleAssignment" ALTER COLUMN "communityId" SET NOT NULL;

-- Drop the single-column foreign keys being replaced by compound ones.
ALTER TABLE "RoleAssignment" DROP CONSTRAINT "RoleAssignment_memberId_fkey";
ALTER TABLE "RoleAssignment" DROP CONSTRAINT "RoleAssignment_roleDefinitionId_fkey";

-- Wallet: replace global address uniqueness with (address, network).
DROP INDEX "Wallet_address_key";
CREATE UNIQUE INDEX "Wallet_address_network_key" ON "Wallet"("address", "network");

-- Compound-unique targets required by the new RoleAssignment FKs.
CREATE UNIQUE INDEX "Member_id_communityId_key" ON "Member"("id", "communityId");
CREATE UNIQUE INDEX "RoleDefinition_id_communityId_key" ON "RoleDefinition"("id", "communityId");

-- New compound foreign keys enforcing same-community assignments.
ALTER TABLE "RoleAssignment"
  ADD CONSTRAINT "RoleAssignment_memberId_communityId_fkey"
  FOREIGN KEY ("memberId", "communityId")
  REFERENCES "Member"("id", "communityId")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "RoleAssignment"
  ADD CONSTRAINT "RoleAssignment_roleDefinitionId_communityId_fkey"
  FOREIGN KEY ("roleDefinitionId", "communityId")
  REFERENCES "RoleDefinition"("id", "communityId")
  ON DELETE CASCADE ON UPDATE CASCADE;

CREATE INDEX "RoleAssignment_communityId_idx" ON "RoleAssignment"("communityId");

-- CreateTable: AuthChallenge
CREATE TABLE "AuthChallenge" (
    "id" TEXT NOT NULL,
    "accountAddress" TEXT NOT NULL,
    "homeDomain" TEXT NOT NULL,
    "nonce" TEXT NOT NULL,
    "network" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuthChallenge_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "AuthChallenge_accountAddress_consumedAt_idx" ON "AuthChallenge"("accountAddress", "consumedAt");
CREATE INDEX "AuthChallenge_expiresAt_idx" ON "AuthChallenge"("expiresAt");
CREATE INDEX "AuthChallenge_nonce_idx" ON "AuthChallenge"("nonce");

COMMIT;
