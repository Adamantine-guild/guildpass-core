-- Phase 07: Pass lifecycle persistence.
--
-- 1. PassDefinition: reusable community-controlled credential template
--    (name unique per community; state gates new issuance only).
-- 2. Pass: individual off-chain credential issued to a community
--    Member under a PassDefinition, with compound foreign keys to
--    PassDefinition(id, communityId), Member(id, communityId) for both
--    the holder and the issuing admin — cross-community credential
--    references are impossible at the database level.
--
-- Issued Passes are never hard-deleted by the application: revocation
-- is terminal and replacements receive new identifiers. Rows cascade
-- only with their Community (there is no community/member/definition
-- deletion API).

BEGIN;

-- CreateTable: PassDefinition
CREATE TABLE "PassDefinition" (
    "id" TEXT NOT NULL,
    "communityId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "state" TEXT NOT NULL DEFAULT 'active',
    "defaultValiditySeconds" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PassDefinition_pkey" PRIMARY KEY ("id")
);

-- CreateTable: Pass
CREATE TABLE "Pass" (
    "id" TEXT NOT NULL,
    "communityId" TEXT NOT NULL,
    "passDefinitionId" TEXT NOT NULL,
    "memberId" TEXT NOT NULL,
    "issuedByMemberId" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'active',
    "issuedAt" TIMESTAMP(3) NOT NULL,
    "validFrom" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Pass_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
-- Unique indexes must exist before the compound foreign keys below:
-- PostgreSQL requires a matching unique constraint on the referenced
-- columns at ALTER TABLE time.
CREATE UNIQUE INDEX "PassDefinition_communityId_name_key" ON "PassDefinition"("communityId", "name");
CREATE UNIQUE INDEX "PassDefinition_id_communityId_key" ON "PassDefinition"("id", "communityId");
CREATE INDEX "PassDefinition_communityId_idx" ON "PassDefinition"("communityId");

CREATE UNIQUE INDEX "Pass_id_communityId_key" ON "Pass"("id", "communityId");
CREATE INDEX "Pass_communityId_idx" ON "Pass"("communityId");
CREATE INDEX "Pass_memberId_idx" ON "Pass"("memberId");
CREATE INDEX "Pass_passDefinitionId_idx" ON "Pass"("passDefinitionId");
CREATE INDEX "Pass_issuedByMemberId_idx" ON "Pass"("issuedByMemberId");

-- AlterTable foreign keys
ALTER TABLE "PassDefinition"
  ADD CONSTRAINT "PassDefinition_communityId_fkey"
  FOREIGN KEY ("communityId") REFERENCES "Community"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Pass"
  ADD CONSTRAINT "Pass_communityId_fkey"
  FOREIGN KEY ("communityId") REFERENCES "Community"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Pass"
  ADD CONSTRAINT "Pass_passDefinitionId_communityId_fkey"
  FOREIGN KEY ("passDefinitionId", "communityId")
  REFERENCES "PassDefinition"("id", "communityId")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Pass"
  ADD CONSTRAINT "Pass_memberId_communityId_fkey"
  FOREIGN KEY ("memberId", "communityId")
  REFERENCES "Member"("id", "communityId")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Pass"
  ADD CONSTRAINT "Pass_issuedByMemberId_communityId_fkey"
  FOREIGN KEY ("issuedByMemberId", "communityId")
  REFERENCES "Member"("id", "communityId")
  ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
