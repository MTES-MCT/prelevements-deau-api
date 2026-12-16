ALTER TYPE "DeclarationProcessingStatus" ADD VALUE 'WITHDRAWN';
ALTER TABLE "Declaration"
  ADD COLUMN "withdrawnAt" TIMESTAMP(3),
  ADD COLUMN "withdrawnByUserId" UUID;
CREATE TABLE "WithdrawnDeclarationFile" (
  "storageKey" TEXT PRIMARY KEY,
  "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "WithdrawnDeclarationFile_nextAttemptAt_idx" ON "WithdrawnDeclarationFile"("nextAttemptAt");
