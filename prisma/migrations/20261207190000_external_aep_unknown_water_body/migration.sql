-- An ICPE connected to a public water supply may not know the underlying resource.
ALTER TABLE "PointPrelevement"
  ALTER COLUMN "waterBodyType" DROP NOT NULL,
  ADD CONSTRAINT "PointPrelevement_water_body_or_external_aep" CHECK (
    "waterBodyType" IS NOT NULL OR (
      "nature" IS NOT DISTINCT FROM 'AEP' AND "collectionMode" IS NOT DISTINCT FROM 'EXTERNAL'
    )
  );
