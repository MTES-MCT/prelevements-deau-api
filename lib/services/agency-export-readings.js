import {Prisma} from '@prisma/client'
import {getCompatibleMetricTypeCodes, METRIC_TYPE_CODES} from '../constants/metric-type-codes.js'

const idsSql = ids => Prisma.join(ids.map(id => Prisma.sql`${id}::uuid`))
const indexCodes = getCompatibleMetricTypeCodes(METRIC_TYPE_CODES.INDEX)

// Excel retains at most 15 significant decimal digits. Preserve a larger index as exact text.
function excelDecimal(value) {
  if (value == null) return null
  const decimal = new Prisma.Decimal(value)
  return decimal.precision() <= 15 ? decimal.toNumber() : decimal.toFixed()
}

function resolvedIndex(physical, manual) {
  if (physical != null && manual != null && !new Prisma.Decimal(physical).equals(manual)) return null
  return physical ?? manual
}

function usableIndex(key, blocked, physical, manual) {
  return physical[blocked] || manual[blocked] ? null : resolvedIndex(physical[key], manual[key])
}

export function reconcileAgencyReadings(manual = {}, physical = {}) {
  const remarks = []
  const start = usableIndex('opening', 'startBlocked', physical, manual)
  const end = usableIndex('closing', 'endBlocked', physical, manual)
  if (start == null) remarks.push('Index d’ouverture manquant ou contradictoire.')
  if (end == null) remarks.push('Index de clôture manquant ou contradictoire.')
  if (manual.changed) remarks.push('Panne ou remplacement de compteur signalé. Volume à vérifier.')
  if (manual.conflict || physical.conflict) remarks.push('Relevés incohérents ou invalidés pendant la campagne.')
  let volume = null
  let allocatedVolume = null
  if (physical.hasPhysical && !physical.complete) remarks.push('Couverture des volumes publiés incomplète.')
  if (start != null && end != null && !manual.changed && !manual.conflict && !physical.conflict) {
    const difference = new Prisma.Decimal(end).minus(start)
    if (difference.isNegative()) remarks.push('Index de clôture inférieur à l’index d’ouverture.')
    else if (!physical.hasPhysical) volume = difference
    else if (physical.complete && difference.equals(physical.volume)) {
      volume = physical.volume
      allocatedVolume = physical.allocatedVolume
    } else if (physical.complete) remarks.push('Écart entre les index et les volumes publiés.')
  }
  return {startIndex: excelDecimal(start), endIndex: excelDecimal(end),
    volume: excelDecimal(volume), allocatedVolume: excelDecimal(allocatedVolume), external: Boolean(physical.external),
    manualOnly: !physical.hasPhysical, changeReason: manual.changeReason, remarks}
}

function declaredReadings(client, meterIds, zoneIds, dates) {
  // Date-only declaration inputs are civil dates and have already been normalized to m³.
  return client.$queryRaw`
    WITH readings AS (
      SELECT c."compteurId", COALESCE(c.metadata->>'readingDate', to_char(v."periodStart", 'YYYY-MM-DD')) AS day,
        min(v.value) AS low, max(v.value) AS high,
        bool_or(c.metadata->'campaignMeterChangeBlocked' = 'true'::jsonb OR change.reason IS NOT NULL) AS changed,
        string_agg(DISTINCT change.reason, E'\n') AS reason
      FROM "Chunk" c JOIN "ChunkValue" v ON v."chunkId" = c.id
      JOIN "Source" s ON s.id = c."sourceId"
      JOIN "Declaration" declaration ON declaration.id = s."declarationId" AND declaration."declarantUserId" = c."preleveurUserId"
      LEFT JOIN "CollectionResponse" response ON response."declarationId" = declaration.id AND response."firstSubmittedAt" IS NOT NULL
      LEFT JOIN LATERAL (
        SELECT NULLIF(btrim(m->>'meterChangeReason'), '') AS reason
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(response."submittedData"->'meters') = 'array'
          THEN response."submittedData"->'meters' ELSE '[]'::jsonb END) m
        WHERE m->>'compteurId' = c."compteurId"::text AND m->'meterChanged' = 'true'::jsonb
      ) change ON true
      WHERE c."compteurId" IN (${idsSql(meterIds)}) AND c."calculationStrategy" = 'GENERIC'
        AND EXISTS (SELECT 1 FROM "PointPrelevementZone" z WHERE z."pointPrelevementId" = c."pointPrelevementId"
          AND z."zoneId" IN (${idsSql(zoneIds)}))
        AND declaration."withdrawnAt" IS NULL AND declaration."processingStatus" <> 'WITHDRAWN'
        AND s.type = 'DECLARATION' AND s.status = 'COMPLETED' AND s."globalInstructionStatus" <> 'REJECTED'
        AND c."instructionStatus" <> 'REJECTED' AND v."valueKind" = 'DECLARED'
        AND v."metricTypeCode" IN (${Prisma.join(indexCodes)}) AND v.unit IN ('m³','m3')
        AND c."minDate" <= ${dates.end}::date AND c."maxDate" >= ${dates.start}::date
      GROUP BY c."compteurId", day
    ), ordered AS (
      SELECT *, lag(high) OVER (PARTITION BY "compteurId" ORDER BY day) AS previous
      FROM readings WHERE day BETWEEN ${dates.start} AND ${dates.end}
    )
    SELECT "compteurId" AS "meterId", min(low) FILTER (WHERE day = ${dates.start}) AS opening,
      min(low) FILTER (WHERE day = ${dates.end}) AS closing,
      bool_or(low <> high OR low < 0 OR low < previous) AS conflict, bool_or(changed) AS changed,
      string_agg(DISTINCT reason, E'\n') AS "changeReason",
      bool_or((low <> high OR low < 0) AND day = ${dates.start}) AS "startBlocked",
      bool_or((low <> high OR low < 0) AND day = ${dates.end}) AS "endBlocked"
    FROM ordered GROUP BY "compteurId"`
}

function publishedReadings(client, meterIds, zoneIds, dates) {
  // Only current, admissible revisions can anchor an interval. Keep a chain of consecutive,
  // active publications and their accepted contributions; summing both receipts and meters
  // would double the same water. The snapshot also records shares outside the application.
  return client.$queryRaw`
    WITH readings AS (
      SELECT r."compteurId", r."observedAt", r."currentRevisionId", v.index, v.admissible,
        (r."observedAt" AT TIME ZONE 'Europe/Paris')::date AS day,
        lead(r."observedAt") OVER (PARTITION BY r."compteurId" ORDER BY r."observedAt") AS next
      FROM "MeterReading" r LEFT JOIN "MeterReadingRevision" v ON v.id = r."currentRevisionId"
      WHERE r."compteurId" IN (${idsSql(meterIds)}) AND r."observedAt" >= (${dates.start}::date::timestamp AT TIME ZONE 'Europe/Paris')
        AND r."observedAt" < ((${dates.end}::date + 1)::timestamp AT TIME ZONE 'Europe/Paris')
    ), boundaries AS (
      SELECT "compteurId", day, coalesce(
        min("observedAt") FILTER (WHERE "observedAt" = (day::timestamp AT TIME ZONE 'Europe/Paris')),
        CASE WHEN count(*) = 1 THEN min("observedAt") END
      ) AS instant
      FROM readings WHERE day IN (${dates.start}::date, ${dates.end}::date) GROUP BY "compteurId", day
    ), meters AS (
      SELECT "compteurId", min(instant) FILTER (WHERE day = ${dates.start}::date) AS first,
        max(instant) FILTER (WHERE day = ${dates.end}::date) AS last,
        bool_or(day = ${dates.start}::date) AS "hasStart", bool_or(day = ${dates.end}::date) AS "hasEnd"
      FROM boundaries GROUP BY "compteurId"
    ), intervals AS (
      SELECT p."compteurId", p."periodStart", p."periodEnd", p."physicalVolume",
        p."outOfScopeVolume" > 0 OR p."allocationSnapshot" @> '[{"inScope":false}]'::jsonb OR shares.external AS external,
        shares.visible, COALESCE(
          s.status = 'COMPLETED' AND s."globalInstructionStatus" <> 'REJECTED'
          AND start.admissible AND finish.admissible AND start.next = p."periodEnd"
          AND start."currentRevisionId" = p."startRevisionId" AND finish."currentRevisionId" = p."endRevisionId"
          AND shares.valid AND shares.total = p."inScopeVolume"
          AND finish.index - start.index = p."physicalVolume", false) AS valid,
        lag(p."periodEnd") OVER (PARTITION BY p."compteurId" ORDER BY p."periodStart", p.id) AS previous
      FROM "MeterPublication" p JOIN meters m ON m."compteurId" = p."compteurId"
      JOIN "Source" s ON s.id = p."sourceId"
      LEFT JOIN readings start ON start."compteurId" = p."compteurId" AND start."observedAt" = p."periodStart"
      LEFT JOIN readings finish ON finish."compteurId" = p."compteurId" AND finish."observedAt" = p."periodEnd"
      LEFT JOIN LATERAL (
        SELECT sum(v.volume) AS total, sum(v.volume) FILTER (WHERE z.visible) AS visible,
          bool_or(NOT z.visible) AS external,
          bool_and(c."sourceId" = p."sourceId" AND c."instructionStatus" IN ('AUTOMATICALLY_VALIDATED','VALIDATED')
            AND c."exploitationId" = a."exploitationId" AND c."pointPrelevementId" = e."pointPrelevementId"
            AND c."preleveurUserId" = e."declarantUserId" AND c."compteurId" = p."compteurId") AS valid
        FROM "MeterVolumeContribution" v JOIN "ChunkValue" cv ON cv.id = v."chunkValueId"
        JOIN "Chunk" c ON c.id = cv."chunkId"
        JOIN "MeterAllocationVersion" av ON av.id = v."allocationVersionId" JOIN "MeterAllocation" a ON a.id = av."allocationId"
        JOIN "DeclarantPointPrelevement" e ON e.id = a."exploitationId"
        JOIN "PointPrelevement" point ON point.id = c."pointPrelevementId" JOIN "User" owner ON owner.id = c."preleveurUserId"
        CROSS JOIN LATERAL (SELECT point."deletedAt" IS NULL AND owner."deletedAt" IS NULL AND point."flowType" = 'PRELEVEMENT'
          AND EXISTS (SELECT 1 FROM "PointPrelevementZone" z WHERE z."pointPrelevementId" = point.id
            AND z."zoneId" IN (${idsSql(zoneIds)})) AS visible) z
        WHERE v."publicationId" = p.id
      ) shares ON true
      WHERE p.active AND p."periodStart" < m.last AND p."periodEnd" > m.first
    ), publication AS (
      SELECT "compteurId", min("periodStart") AS first, max("periodEnd") AS last,
        bool_and(valid AND (previous IS NULL OR previous = "periodStart")) AS continuous, bool_or(external) AS external,
        sum("physicalVolume") AS volume, sum(visible) AS allocated
      FROM intervals GROUP BY "compteurId"
    ), source_meters AS (
      SELECT DISTINCT "compteurId" FROM readings
      UNION SELECT "compteurId" FROM "MeterStream"
      WHERE "compteurId" IN (${idsSql(meterIds)}) AND enabled AND provider <> 'manual-collection'
        AND "activatedAt" < ((${dates.end}::date + 1)::timestamp AT TIME ZONE 'Europe/Paris')
    )
    SELECT sm."compteurId" AS "meterId", true AS "hasPhysical", bool_or(NOT coalesce(r.admissible,false))
        FILTER (WHERE r."observedAt" IS NOT NULL AND (m.first IS NULL OR r."observedAt" >= m.first)
          AND (m.last IS NULL OR r."observedAt" <= m.last)) AS conflict,
      min(r.index) FILTER (WHERE r."observedAt" = m.first AND r.admissible) AS opening,
      min(r.index) FILTER (WHERE r."observedAt" = m.last AND r.admissible) AS closing,
      coalesce(m."hasStart", false) AND NOT bool_or(coalesce(r."observedAt" = m.first AND r.admissible, false)) AS "startBlocked",
      coalesce(m."hasEnd", false) AND NOT bool_or(coalesce(r."observedAt" = m.last AND r.admissible, false)) AS "endBlocked",
      p.external, p.continuous AND m.first = p.first AND m.last = p.last AS complete, p.volume, p.allocated AS "allocatedVolume"
    FROM source_meters sm LEFT JOIN readings r ON r."compteurId" = sm."compteurId"
    LEFT JOIN meters m ON m."compteurId" = sm."compteurId"
    LEFT JOIN publication p ON p."compteurId" = sm."compteurId"
    GROUP BY sm."compteurId", m."hasStart", m."hasEnd", m.first, m.last, p.first, p.last, p.external, p.continuous, p.volume, p.allocated`
}

export async function getAgencyMeterFigures(client, meterIds, zoneIds, dates) {
  const result = new Map()
  // Bound SQL parameters and keep historical telemetry aggregation in PostgreSQL.
  for (let offset = 0; offset < meterIds.length; offset += 200) {
    const batch = meterIds.slice(offset, offset + 200)
    // The pinned export connection executes these reads on the same snapshot.
    // eslint-disable-next-line no-await-in-loop
    const manualRows = await declaredReadings(client, batch, zoneIds, dates)
    // eslint-disable-next-line no-await-in-loop
    const physicalRows = await publishedReadings(client, batch, zoneIds, dates)
    const manual = new Map(manualRows.map(row => [row.meterId, row]))
    const physical = new Map(physicalRows.map(row => [row.meterId, row]))
    for (const id of batch) result.set(id, reconcileAgencyReadings(manual.get(id), physical.get(id)))
  }
  return result
}
