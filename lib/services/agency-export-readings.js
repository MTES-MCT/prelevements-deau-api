import {Prisma} from '@prisma/client'
import {getCompatibleMetricTypeCodes, METRIC_TYPE_CODES} from '../constants/metric-type-codes.js'
import {COLLECTION_CAMPAIGN_TYPE, DROPT_CAMPAIGN_SOURCE_ID} from '../validation/collection-campaigns.js'
import {CAMPAIGN_READING_DATES} from './campaign-readings.js'

const idsSql = ids => Prisma.join(ids.map(id => Prisma.sql`${id}::uuid`))
const indexCodes = getCompatibleMetricTypeCodes(METRIC_TYPE_CODES.INDEX)
const droptPreviousClosing = '2025-10-31'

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

function canUsePreviousClosing(previousClosing, manual, physical) {
  if (previousClosing == null || manual.changed || manual.startBlocked || physical.startBlocked
    || manual.opening != null || physical.opening != null) return false
  const index = new Prisma.Decimal(previousClosing)
  return index.gt(0)
    && [manual.minimum, physical.minimum, manual.closing, physical.closing].every(value => value == null || index.lte(value))
}

function readingOrigins(start, end, manual, physical) {
  return {
    startDeclared: start != null && manual.opening != null,
    endDeclared: end != null && manual.closing != null,
    startObservedAt: start != null && physical.opening != null ? physical.first : null,
    endObservedAt: end != null && physical.closing != null ? physical.last : null
  }
}

function readingRemarks(start, end, manual, physical) {
  const remarks = []
  if (start == null) {
    remarks.push(manual.startBlocked || physical.startBlocked || manual.opening != null
      ? 'Index de début invalidé ou contradictoire.' : 'Index de début manquant.')
  }
  if (end == null) {
    remarks.push(manual.endBlocked || physical.endBlocked || manual.closing != null
      ? 'Index de fin invalidé ou contradictoire.' : 'Index de fin manquant.')
  }
  if (manual.changed) remarks.push('Panne ou remplacement de compteur signalé. Volume à vérifier.')
  if (manual.conflict || physical.conflict) remarks.push('Relevés incohérents ou invalidés pendant la campagne.')
  if (physical.hasPhysical && !physical.complete) remarks.push('Couverture des volumes publiés incomplète.')
  return remarks
}

export function reconcileAgencyReadings(manual = {}, physical = {}, previousClosing = null) {
  const usePreviousClosing = canUsePreviousClosing(previousClosing, manual, physical)
  const start = usePreviousClosing ? previousClosing : usableIndex('opening', 'startBlocked', physical, manual)
  const end = usableIndex('closing', 'endBlocked', physical, manual)
  const remarks = readingRemarks(start, end, manual, physical)
  let volume = null
  let allocatedVolume = null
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
    startIndexDate: usePreviousClosing ? droptPreviousClosing : null,
    ...readingOrigins(start, end, manual, physical),
    volume: excelDecimal(volume), allocatedVolume: excelDecimal(allocatedVolume), external: Boolean(physical.external),
    manualOnly: !physical.hasPhysical, changeReason: manual.changeReason, remarks}
}

// The first Dropt prefill stored the source rows and checksum but omitted the
// date. Version 1 reads only column V, the previous campaign's closing index.
async function droptPreviousReadings(client, meterIds, zoneIds, dates) {
  if (dates.start !== CAMPAIGN_READING_DATES[0] || dates.end !== CAMPAIGN_READING_DATES.at(-1)) return new Map()
  const rows = await client.$queryRaw`
    WITH proposals AS (
      SELECT m.id, r.id AS response, r."prefillMetadata" AS metadata, m."serialNumber", proposed,
        CASE WHEN proposed#>>'{offSeason,indexStart}' ~ '^[0-9]{1,12}([.][0-9]{1,4})?$'
          THEN (proposed#>>'{offSeason,indexStart}')::numeric END AS value
      FROM "CollectionCampaign" campaign JOIN "CollectionResponse" r ON r."campaignId" = campaign.id
      JOIN "DeclarantPointPrelevement" e ON e.id = r."exploitationId" AND e."declarantUserId" = r."preleveurUserId"
      JOIN "User" owner ON owner.id = e."declarantUserId" AND owner."deletedAt" IS NULL
      JOIN "PointPrelevement" p ON p.id = e."pointPrelevementId" AND p."deletedAt" IS NULL AND p."flowType" = 'PRELEVEMENT'
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(r."prefillData"->'meters') = 'array'
        THEN r."prefillData"->'meters' ELSE '[]'::jsonb END) proposed
      JOIN "Compteur" m ON proposed->>'compteurId' = m.id::text AND m."deletedAt" IS NULL
      WHERE campaign.type = ${COLLECTION_CAMPAIGN_TYPE} AND campaign."sourceId" = ${DROPT_CAMPAIGN_SOURCE_ID}
        AND r."firstSubmittedAt" IS NULL AND r."declarationId" IS NULL AND r."publicationStatus" = 'NOT_SUBMITTED'
        AND m.id IN (${idsSql(meterIds)})
        AND (e."startDate" IS NULL OR e."startDate" <= ${droptPreviousClosing}::date)
        AND (e."endDate" IS NULL OR e."endDate" >= ${dates.start}::date)
        AND EXISTS (SELECT 1 FROM "MeterAllocation" a WHERE a."exploitationId" = e.id AND a."compteurId" = m.id)
        AND EXISTS (SELECT 1 FROM "PointPrelevementZone" z WHERE z."pointPrelevementId" = p.id AND z."zoneId" IN (${idsSql(zoneIds)}))
        AND NOT EXISTS (
          SELECT 1 FROM "Chunk" c JOIN "ChunkValue" v ON v."chunkId" = c.id JOIN "Source" s ON s.id = c."sourceId"
          WHERE c."compteurId" = m.id AND v."metricTypeCode" IN (${Prisma.join(indexCodes)}) AND v."valueKind" = 'DECLARED'
            AND (c."instructionStatus" = 'REJECTED' OR s."globalInstructionStatus" = 'REJECTED')
            AND COALESCE(c.metadata->>'readingDate', to_char(v."periodStart", 'YYYY-MM-DD')) = ${dates.start}
        )
    )
    SELECT id, min(value) AS opening FROM proposals
    GROUP BY id HAVING count(*) = count(DISTINCT response) AND min(value) = max(value)
      AND bool_and((value > 0 AND NULLIF(btrim(proposed->>'serialNumber'), '') = "serialNumber"
        AND metadata @> '{"version":1}'::jsonb AND metadata->>'sourceSha256' ~ '^[[:xdigit:]]{64}$'
        AND jsonb_typeof(metadata->'rows') = 'array' AND metadata#>>'{rows,0}' ~ '^[1-9][0-9]*$'
        AND (NOT (metadata ? 'sourceIndexDate') OR metadata->>'sourceIndexDate' = ${droptPreviousClosing})
        AND coalesce(metadata->'readingNeedsReview', 'false'::jsonb) = 'false'::jsonb
        AND NOT (metadata ? 'physicalRepair')) IS TRUE)`
  return new Map(rows.map(row => [row.id, row.opening]))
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
      min(low) FILTER (WHERE day = ${dates.end}) AS closing, min(low) AS minimum,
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
    ), meters AS (
      SELECT "compteurId", min("observedAt") FILTER (WHERE day = ${dates.start}::date) AS first,
        max("observedAt") FILTER (WHERE day = ${dates.end}::date) AS last
      FROM readings WHERE day IN (${dates.start}::date, ${dates.end}::date) GROUP BY "compteurId"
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
    SELECT sm."compteurId" AS "meterId", true AS "hasPhysical", m.first, m.last,
      min(r.index) FILTER (WHERE r.admissible) AS minimum, bool_or(NOT coalesce(r.admissible,false))
        FILTER (WHERE r."observedAt" IS NOT NULL AND (m.first IS NULL OR r."observedAt" >= m.first)
          AND (m.last IS NULL OR r."observedAt" <= m.last)) AS conflict,
      min(r.index) FILTER (WHERE r."observedAt" = m.first AND r.admissible) AS opening,
      min(r.index) FILTER (WHERE r."observedAt" = m.last AND r.admissible) AS closing,
      m.first IS NOT NULL AND NOT bool_or(coalesce(r."observedAt" = m.first AND r.admissible, false)) AS "startBlocked",
      m.last IS NOT NULL AND NOT bool_or(coalesce(r."observedAt" = m.last AND r.admissible, false)) AS "endBlocked",
      p.external, p.continuous AND m.first = p.first AND m.last = p.last AS complete, p.volume, p.allocated AS "allocatedVolume"
    FROM source_meters sm LEFT JOIN readings r ON r."compteurId" = sm."compteurId"
    LEFT JOIN meters m ON m."compteurId" = sm."compteurId"
    LEFT JOIN publication p ON p."compteurId" = sm."compteurId"
    GROUP BY sm."compteurId", m.first, m.last, p.first, p.last, p.external, p.continuous, p.volume, p.allocated`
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
    // eslint-disable-next-line no-await-in-loop
    const previous = await droptPreviousReadings(client, batch, zoneIds, dates)
    const manual = new Map(manualRows.map(row => [row.meterId, row]))
    const physical = new Map(physicalRows.map(row => [row.meterId, row]))
    for (const id of batch) result.set(id, reconcileAgencyReadings(manual.get(id), physical.get(id), previous.get(id)))
  }
  return result
}
