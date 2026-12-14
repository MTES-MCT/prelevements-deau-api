import {Prisma} from '@prisma/client'
import {NATIVE_TIME_ZONE} from '../util/native-temporal.js'
import {CHUNK_VALUE_SUMMARY_VERSION} from './chunk-value-summaries.js'

// List candidates from the small date envelopes on Chunk. Dates may be UTC or
// local, so include the adjacent days. Only actual values can confirm a year.
// On submission we already have a candidate and can skip the envelope scan.
function candidateYears(requestedYear, currentYear) {
  if (requestedYear != null) {
    return Prisma.sql`SELECT DISTINCT "zoneId", ${requestedYear}::int AS year FROM points`
  }
  return Prisma.sql`
    SELECT bounds."zoneId", generate_series(
      GREATEST(1001, extract(year FROM (first_day - 1) + interval '2 months')::int),
      LEAST(${currentYear}::int, extract(year FROM (last_day + 1) + interval '2 months')::int)
    ) AS year
    FROM (
      SELECT p."zoneId", min(c."minDate") AS first_day, max(c."maxDate") AS last_day
      FROM points p
      JOIN LATERAL (
        SELECT "minDate", "maxDate" FROM "Chunk" WHERE "pointPrelevementId" = p.id AND "compteurId" IS NOT NULL
        OFFSET 0
      ) c ON true
      GROUP BY p."zoneId"
    ) bounds`
}

// A valid summary wholly inside the campaign proves coverage. For a partially
// overlapping range, do not infer intermediate years from its two extremes.
function hasCampaignMeasurement() {
  return Prisma.sql`
    SELECT 1
    FROM points p
    JOIN LATERAL (
      SELECT c.id, c."sourceId", c."preleveurUserId", c."calculationStrategy", c.metadata
      FROM "Chunk" c
      WHERE c."pointPrelevementId" = p.id AND c."compteurId" IS NOT NULL
        AND c."instructionStatus" <> 'REJECTED'
        AND c."minDate" <= y.until_day AND c."maxDate" >= y.first_day - 1
      OFFSET 0
    ) c ON true
    JOIN "User" u ON u.id = c."preleveurUserId" AND u."deletedAt" IS NULL
    JOIN "Source" s ON s.id = c."sourceId" AND s.status = 'COMPLETED' AND s."globalInstructionStatus" <> 'REJECTED'
    LEFT JOIN "ChunkValueSummary" summary ON summary."chunkId" = c.id
      AND summary.valid AND summary."formatVersion" = ${CHUNK_VALUE_SUMMARY_VERSION}
    WHERE p."zoneId" = y."zoneId"
      AND CASE
        WHEN summary."valueCount" = 0 THEN false
        WHEN summary."chunkId" IS NOT NULL AND EXISTS (
          SELECT 1 FROM jsonb_to_recordset(summary.groups) AS g("minPeriodStart" timestamp, "maxPeriodEnd" timestamp)
          WHERE g."minPeriodStart" >= y.first_day AND g."maxPeriodEnd" < y.until_day - 1
        ) THEN true
        ELSE EXISTS (
          SELECT 1 FROM "ChunkValue" cv
          CROSS JOIN LATERAL (
            SELECT CASE WHEN c.metadata->>'nativeTemporal' = 'true' THEN ${NATIVE_TIME_ZONE}
              WHEN c."calculationStrategy" = 'METER' AND cv.frequency = 'irregular' THEN 'Europe/Paris'
              ELSE 'UTC' END AS zone
          ) calendar
          WHERE cv."chunkId" = c.id
            AND cv."periodStart" < y.until_day
            AND cv."periodStart" AT TIME ZONE 'UTC' AT TIME ZONE calendar.zone < y.until_day
            AND greatest(cv."periodStart", cv."periodEnd" - interval '1 millisecond')
              AT TIME ZONE 'UTC' AT TIME ZONE calendar.zone >= y.first_day
        )
      END
    LIMIT 1`
}

export function buildAgencyYearsQuery(zoneIds, currentYear, requestedYear = null) {
  const scopedIds = Prisma.join(zoneIds.map(id => Prisma.sql`${id}::uuid`))
  const lower = requestedYear ?? 1001
  const upper = requestedYear ?? currentYear
  return Prisma.sql`
    WITH points AS MATERIALIZED (
      SELECT z."pointPrelevementId" AS id, z."zoneId"
      FROM "PointPrelevementZone" z JOIN "PointPrelevement" p ON p.id = z."pointPrelevementId"
      WHERE z."zoneId" IN (${scopedIds}) AND p."deletedAt" IS NULL AND p."flowType" = 'PRELEVEMENT'
    ), allocations AS (
      SELECT p."zoneId",
        GREATEST(e."startDate", COALESCE((v."startDate" AT TIME ZONE 'Europe/Paris')::date, a."createdAt"::date)) AS first_day,
        LEAST(e."endDate", ((v."endDate" - INTERVAL '1 millisecond') AT TIME ZONE 'Europe/Paris')::date,
          m."deletedAt"::date, (CURRENT_TIMESTAMP AT TIME ZONE 'Europe/Paris')::date) AS last_day
      FROM points p JOIN "DeclarantPointPrelevement" e ON e."pointPrelevementId" = p.id
      JOIN "User" u ON u.id = e."declarantUserId" AND u."deletedAt" IS NULL
      JOIN "MeterAllocation" a ON a."exploitationId" = e.id JOIN "Compteur" m ON m.id = a."compteurId"
      LEFT JOIN "MeterAllocationVersion" v ON v."allocationId" = a.id
    ), known AS MATERIALIZED (
      SELECT "zoneId", year FROM "AnnualAgencyReference" WHERE "zoneId" IN (${scopedIds}) AND year BETWEEN ${lower} AND ${upper}
      UNION
      SELECT "zoneId", generate_series(
        GREATEST(${lower}::int, extract(year FROM first_day + interval '2 months')::int),
        LEAST(${upper}::int, extract(year FROM last_day + interval '2 months')::int)
      ) FROM allocations WHERE first_day <= last_day
    ), missing AS (
      ${candidateYears(requestedYear, currentYear)}
      EXCEPT SELECT "zoneId", year FROM known
    ), dates AS (
      SELECT "zoneId", year, make_date(year - 1, 11, 1) AS first_day, make_date(year, 11, 1) AS until_day FROM missing
    )
    SELECT "zoneId", year FROM known
    UNION ALL
    SELECT y."zoneId", y.year FROM dates y JOIN LATERAL (${hasCampaignMeasurement()}) found ON true
    ${requestedYear == null ? Prisma.sql`ORDER BY year DESC, "zoneId"` : Prisma.sql`LIMIT 1`}`
}
