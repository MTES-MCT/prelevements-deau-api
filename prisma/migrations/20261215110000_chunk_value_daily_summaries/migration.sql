BEGIN;

-- Keep v1 group summaries valid. A checked, null daily value means that at
-- least one observation was incompatible; replays must not rescan it.
ALTER TABLE "ChunkValueSummary"
  ADD COLUMN daily jsonb,
  ADD COLUMN "dailyChecked" boolean NOT NULL DEFAULT false;

-- Values already invalidate the summary per statement. A change to the
-- interpretation of those values must serialize with the same state row.
CREATE FUNCTION invalidate_chunk_daily_metadata() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "ChunkValueSummary" ("chunkId", valid) VALUES (NEW.id, false)
  ON CONFLICT ("chunkId") DO UPDATE SET valid = false, "updatedAt" = CURRENT_TIMESTAMP;
  RETURN NULL;
END $$;

CREATE TRIGGER chunk_daily_metadata AFTER UPDATE OF metadata, "calculationStrategy" ON "Chunk"
FOR EACH ROW WHEN (
  OLD."calculationStrategy" IS DISTINCT FROM NEW."calculationStrategy"
  OR OLD.metadata->>'nativeTemporal' IS DISTINCT FROM NEW.metadata->>'nativeTemporal'
  OR OLD.metadata->>'valueType' IS DISTINCT FROM NEW.metadata->>'valueType'
) EXECUTE FUNCTION invalidate_chunk_daily_metadata();

-- A necessary condition based on the cheap v1 facts. The individual periods
-- are checked below before publishing a complete daily summary.
CREATE FUNCTION chunk_daily_candidate(metadata jsonb, facts jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT jsonb_array_length(facts) = 1 AND CASE WHEN metadata->>'nativeTemporal' = 'true'
    THEN metadata->>'valueType' IS DISTINCT FROM 'cumulative'
      AND facts #>> '{0,minIntervalPeriodStart}' IS NULL
      AND facts #>> '{0,metricTypeCode}' NOT IN ('volume', 'volume prélevé', 'volume rejeté', 'volume restitué')
    ELSE facts #>> '{0,metricTypeCode}' IN ('débit', 'débit prélevé', 'débit restitué', 'débit réservé')
      OR (facts #>> '{0,metricTypeCode}' IN ('volume', 'volume prélevé', 'volume rejeté', 'volume restitué')
        AND facts #>> '{0,minIntervalPeriodStart}' IS NOT NULL)
    END
$$;

CREATE OR REPLACE FUNCTION refresh_chunk_value_summary(target_chunk_id uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE AS $$
DECLARE current_summary "ChunkValueSummary"%ROWTYPE;
DECLARE summary_groups jsonb;
DECLARE summary_count bigint;
DECLARE summary_daily jsonb;
DECLARE chunk_metadata jsonb;
DECLARE generic boolean;
DECLARE is_native boolean;
DECLARE is_volume boolean;
BEGIN
  -- Refresh and invalidation must serialize BEFORE the data/metadata snapshot.
  PERFORM id FROM "Chunk" WHERE id = target_chunk_id FOR KEY SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO "ChunkValueSummary" ("chunkId") VALUES (target_chunk_id) ON CONFLICT DO NOTHING;
  SELECT * INTO current_summary FROM "ChunkValueSummary" WHERE "chunkId" = target_chunk_id FOR UPDATE;
  SELECT metadata, "calculationStrategy" = 'GENERIC' INTO chunk_metadata, generic
    FROM "Chunk" WHERE id = target_chunk_id;

  IF current_summary.valid AND current_summary."formatVersion" = 1 THEN
    IF current_summary."dailyChecked" OR current_summary.daily IS NOT NULL
      OR NOT generic OR NOT chunk_daily_candidate(chunk_metadata, current_summary.groups)
    THEN RETURN false; END IF;
    summary_groups := current_summary.groups;
    summary_count := current_summary."valueCount";
  ELSE
    WITH value_groups AS (
      SELECT "metricTypeCode", unit, frequency, count(*) AS "valueCount",
        min("periodStart") AS "minPeriodStart", max("periodStart") AS "maxPeriodStart",
        min("periodEnd") AS "minPeriodEnd", max("periodEnd") AS "maxPeriodEnd",
        min("periodStart") FILTER (WHERE "periodEnd" > "periodStart") AS "minIntervalPeriodStart",
        max("periodEnd") FILTER (WHERE "periodEnd" > "periodStart") AS "maxIntervalPeriodEnd",
        max("periodEnd" - CASE WHEN "periodEnd" > "periodStart" THEN interval '1 millisecond' ELSE interval '0' END) AS "maxCoveredPeriodEnd",
        min("periodStart" AT TIME ZONE 'UTC' AT TIME ZONE 'Europe/Paris') AS "minParisPeriodStart",
        min("periodEnd" AT TIME ZONE 'UTC' AT TIME ZONE 'Europe/Paris') AS "minParisPeriodEnd",
        max("periodEnd" AT TIME ZONE 'UTC' AT TIME ZONE 'Europe/Paris') AS "maxParisPeriodEnd"
      FROM "ChunkValue" WHERE "chunkId" = target_chunk_id GROUP BY "metricTypeCode", unit, frequency
    ) SELECT COALESCE(jsonb_agg(to_jsonb(g) ORDER BY g."metricTypeCode", g.unit NULLS FIRST, g.frequency), '[]'::jsonb),
        COALESCE(sum(g."valueCount"), 0)::bigint INTO summary_groups, summary_count FROM value_groups g;
  END IF;

  IF generic AND chunk_daily_candidate(chunk_metadata, summary_groups) THEN
    is_native := COALESCE(chunk_metadata->>'nativeTemporal' = 'true', false);
    is_volume := summary_groups #>> '{0,metricTypeCode}' IN ('volume', 'volume prélevé', 'volume rejeté', 'volume restitué');
    -- Timestamps are UTC without timezone. Only native instants use Réunion
    -- calendar days. A legacy volume spanning two days must be distributed
    -- by the normal reader. Reject the entire chunk if any row is ineligible.
    WITH observations AS (
      SELECT CASE
        WHEN is_native THEN CASE WHEN "periodStart" = "periodEnd"
          THEN ("periodStart" AT TIME ZONE 'UTC' AT TIME ZONE 'Indian/Reunion')::date END
        WHEN NOT is_volume THEN "periodEnd"::date
        WHEN "periodEnd" > "periodStart" AND "periodStart"::date = ("periodEnd" - interval '1 millisecond')::date
          THEN "periodStart"::date
      END AS day, "periodStart", value FROM "ChunkValue" WHERE "chunkId" = target_chunk_id
    ), days AS (
      SELECT day, count(*) AS n, sum(value) AS total, min(value) AS lo, max(value) AS hi,
        CASE WHEN is_native THEN count(DISTINCT "periodStart") <> count(*) ELSE count(*) > 1 END AS duplicate
      FROM observations GROUP BY day
    )
    SELECT jsonb_build_object('version', 1, 'native', is_native, 'metric', summary_groups #>> '{0,metricTypeCode}',
      'unit', summary_groups #>> '{0,unit}', 'frequency', summary_groups #>> '{0,frequency}',
      'days', jsonb_agg(to_jsonb(d) ORDER BY d.day)) INTO summary_daily
    FROM days d HAVING bool_and(d.day IS NOT NULL) AND sum(d.n) = summary_count;
  END IF;
  UPDATE "ChunkValueSummary" SET groups = summary_groups, "valueCount" = summary_count,
    daily = summary_daily, "dailyChecked" = true, "formatVersion" = 1, valid = true,
    "updatedAt" = CURRENT_TIMESTAMP WHERE "chunkId" = target_chunk_id;
  RETURN true;
END $$;

CREATE OR REPLACE FUNCTION refresh_chunk_value_summaries(target_chunk_ids uuid[]) RETURNS integer
LANGUAGE plpgsql VOLATILE AS $$
DECLARE target_id uuid;
DECLARE refreshed integer := 0;
BEGIN
  FOR target_id IN SELECT c.id FROM "Chunk" c
    LEFT JOIN "ChunkValueSummary" s ON s."chunkId" = c.id
    WHERE c.id = ANY(target_chunk_ids) AND (s."chunkId" IS NULL OR NOT s.valid OR s."formatVersion" <> 1
      OR (c."calculationStrategy" = 'GENERIC' AND NOT s."dailyChecked" AND s.daily IS NULL
        AND chunk_daily_candidate(c.metadata, s.groups)))
    ORDER BY c.id
  LOOP
    IF refresh_chunk_value_summary(target_id) THEN refreshed := refreshed + 1; END IF;
  END LOOP;
  RETURN refreshed;
END $$;

COMMIT;
