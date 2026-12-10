CREATE TABLE "AnnualAgencyReference" (
  "zoneId" UUID NOT NULL REFERENCES "Zone"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "year" INTEGER NOT NULL,
  "debtorNumber" TEXT NOT NULL,
  "siret" TEXT,
  "dossierNumber" TEXT NOT NULL,
  "countingCode" TEXT NOT NULL,
  "pointCode" TEXT NOT NULL,
  "serialNumber" TEXT NOT NULL,
  "meterType" TEXT NOT NULL CHECK ("meterType" IN ('volumetric', 'non-volumetric', 'unknown')),
  "flatRate" BOOLEAN NOT NULL,
  "shared" BOOLEAN,
  PRIMARY KEY ("zoneId", "year", "debtorNumber", "dossierNumber", "countingCode", "pointCode", "serialNumber")
);

CREATE INDEX "AnnualAgencyReference_year_serialNumber_idx" ON "AnnualAgencyReference"("year", "serialNumber");
