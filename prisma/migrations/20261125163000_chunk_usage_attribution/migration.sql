BEGIN;

CREATE TYPE "ChunkUsageRole" AS ENUM ('PRIMARY', 'SECONDARY');
ALTER TABLE "Chunk" ADD COLUMN "usageRole" "ChunkUsageRole",
  ADD COLUMN "attributedUsageId" uuid REFERENCES "SandreWaterUse"(id) ON DELETE RESTRICT,
  ADD CONSTRAINT "Chunk_attributed_usage_role" CHECK (
    ("usageRole" IS NOT DISTINCT FROM 'PRIMARY'::"ChunkUsageRole") = ("attributedUsageId" IS NOT NULL)
  );

-- The declared code stays intact. A generic family can mean either sibling if
-- an exploitation uses both. Only an unambiguous role is safe to persist.
CREATE FUNCTION pe_classify_chunk_usage(
  target_id uuid, declared_id uuid, known_at timestamp
) RETURNS TABLE (role "ChunkUsageRole", attributed_id uuid)
LANGUAGE sql STABLE AS $$
  WITH matches AS (
    SELECT e."usageId", primary_use.id = declared.id AS exact_primary,
      (primary_use.id = declared.id OR primary_use."parentId" = declared.id
        OR declared."parentId" = primary_use.id) IS TRUE AS matches_primary,
      EXISTS (SELECT 1 FROM "DeclarantPointPrelevementSecondaryUsage" link
        JOIN "SandreWaterUse" secondary ON secondary.id = link."usageId"
        WHERE link."exploitationId" = e.id AND (known_at IS NULL OR link."createdAt" <= known_at)
          AND (secondary.id = declared.id OR secondary."parentId" = declared.id
            OR declared."parentId" = secondary.id)) AS matches_secondary
    FROM "DeclarantPointPrelevement" e
    JOIN "SandreWaterUse" primary_use ON primary_use.id = e."usageId"
    JOIN "SandreWaterUse" declared ON declared.id = declared_id
    WHERE e.id = target_id AND (known_at IS NULL OR e."updatedAt" <= known_at)
  )
  SELECT CASE WHEN exact_primary OR (matches_primary AND NOT matches_secondary) THEN 'PRIMARY'::"ChunkUsageRole"
              WHEN matches_secondary AND NOT matches_primary THEN 'SECONDARY'::"ChunkUsageRole" END,
    CASE WHEN exact_primary OR (matches_primary AND NOT matches_secondary) THEN "usageId" END
  FROM matches
$$;

-- Only use a known exploitation. For old generic sources without an explicit
-- link, the point, beneficiary and dates must identify exactly one exploitation.
CREATE FUNCTION pe_chunk_usage_exploitation(c "Chunk") RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(c."exploitationId", (
    SELECT CASE WHEN count(*) = 1 AND bool_and(
      (e."startDate" IS NULL OR e."startDate" <= c."minDate")
      AND (e."endDate" IS NULL OR e."endDate" >= c."maxDate")
    ) THEN (array_agg(e.id))[1] END
    FROM "DeclarantPointPrelevement" e
    WHERE c."calculationStrategy" = 'GENERIC'
      AND e."pointPrelevementId" = c."pointPrelevementId"
      -- Older quick declarations recorded the beneficiary on the declaration.
      -- The collector who submitted it is not evidence of ownership.
      AND e."declarantUserId" = COALESCE(c."preleveurUserId", (
        SELECT d."declarantUserId" FROM "Source" s JOIN "Declaration" d ON d.id = s."declarationId"
        WHERE s.id = c."sourceId" AND s.type = 'DECLARATION' AND s.metadata->>'manualQuickDeclaration' = 'true'
      ))
      AND (e."startDate" IS NULL OR e."startDate" <= c."maxDate")
      AND (e."endDate" IS NULL OR e."endDate" >= c."minDate")
  ))
$$;

-- Freeze only classifications supported by the exploitation as it was when
-- the series was created. Subsequent edits leave uncertain old rows untouched.
WITH classified AS MATERIALIZED (
  SELECT c.id, x.role, x.attributed_id FROM "Chunk" c
  CROSS JOIN LATERAL pe_classify_chunk_usage(pe_chunk_usage_exploitation(c), c."usageId", c."createdAt") x
  WHERE x.role IS NOT NULL
)
UPDATE "Chunk" c SET "usageRole" = x.role, "attributedUsageId" = x.attributed_id
FROM classified x WHERE c.id = x.id;

CREATE FUNCTION pe_capture_chunk_usage() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW."exploitationId", NEW."usageId", NEW."pointPrelevementId", NEW."preleveurUserId")
     IS NOT DISTINCT FROM (OLD."exploitationId", OLD."usageId", OLD."pointPrelevementId", OLD."preleveurUserId")
     AND (NEW."exploitationId" IS NOT NULL OR
       (NEW."minDate", NEW."maxDate", NEW."sourceId") IS NOT DISTINCT FROM (OLD."minDate", OLD."maxDate", OLD."sourceId")) THEN
    RETURN NEW;
  END IF;
  SELECT x.role, x.attributed_id INTO NEW."usageRole", NEW."attributedUsageId"
  FROM pe_classify_chunk_usage(pe_chunk_usage_exploitation(NEW), NEW."usageId",
    CASE WHEN TG_OP = 'UPDATE' AND NEW."exploitationId" IS NULL THEN NEW."createdAt" END) x;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "captureAnalyticalUsage" BEFORE INSERT OR UPDATE OF
  "exploitationId", "usageId", "pointPrelevementId", "preleveurUserId", "minDate", "maxDate", "sourceId" ON "Chunk"
  FOR EACH ROW EXECUTE FUNCTION pe_capture_chunk_usage();

COMMIT;
