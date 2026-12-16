CREATE TYPE "DeclarationVerificationStatus" AS ENUM ('NON_VERIFIE', 'A_CLARIFIER', 'VERIFIE');

ALTER TABLE "Declaration"
  ADD COLUMN "verificationStatus" "DeclarationVerificationStatus" NOT NULL DEFAULT 'NON_VERIFIE',
  ADD COLUMN "verificationRevision" INTEGER NOT NULL DEFAULT 0;
CREATE INDEX "Declaration_verificationStatus_createdAt_id_idx"
  ON "Declaration" ("verificationStatus", "createdAt", "id");

ALTER TABLE "DeclarationFile" ADD COLUMN "validationReport" JSONB;

CREATE TABLE "DeclarationVerificationEvent" (
  "id" UUID NOT NULL PRIMARY KEY,
  "declarationId" UUID NOT NULL REFERENCES "Declaration" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "revision" INTEGER NOT NULL,
  "action" TEXT NOT NULL,
  "previousStatus" "DeclarationVerificationStatus" NOT NULL,
  "status" "DeclarationVerificationStatus" NOT NULL,
  "authorUserId" UUID,
  "author" TEXT,
  "note" TEXT,
  "origin" TEXT NOT NULL,
  "externalId" TEXT,
  "sourceHash" TEXT,
  "batchId" TEXT,
  "occurredAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "DeclarationVerificationEvent_declarationId_revision_key"
  ON "DeclarationVerificationEvent" ("declarationId", "revision");
