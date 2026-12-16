import {Prisma} from '@prisma/client'
import {getCompatibleMetricTypeCodes, METRIC_TYPE_CODES} from '../constants/metric-type-codes.js'
import {COLLECTION_CAMPAIGN_TYPE, DROPT_CAMPAIGN_SOURCE_ID} from '../validation/collection-campaigns.js'
import {CAMPAIGN_MANUAL_PROVIDER, CAMPAIGN_READING_DATES} from './campaign-readings.js'

const idsSql = ids => Prisma.join(ids.map(id => Prisma.sql`${id}::uuid`))
const indexCodes = getCompatibleMetricTypeCodes(METRIC_TYPE_CODES.INDEX)
const droptPreviousClosing = '2025-10-31'
const agencyPointFilter = enabled => enabled ? Prisma.sql`AND NULLIF(btrim(p."waterAgencyInternalIdentifier"), '') IS NOT NULL` : Prisma.empty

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

const sourceNames = [
  ['MANUAL', 'Saisie manuelle'], ['SPREADSHEET', 'Fichier'], ['API', 'API'],
  ['NONE', 'Déclaration'], ['TELEMETRY', 'Télérelève']
]

function sourceLabel(sources) {
  const names = sourceNames.filter(([key]) => sources.includes(key)).map(([, label]) => label)
  if (!names.length) return null
  const [first, ...others] = names
  return first + others.map(label => ' et ' + (label === 'API' ? label : label.toLowerCase())).join('')
}

function readingSource(key, index, manual, physical) {
  if (index == null) return {declared: null, source: null}
  const sources = manual[key] == null ? [] : (manual[`${key}Sources`] ?? 'MANUAL').split(',')
  const declared = sourceLabel(sources)
  // The collection form can also publish its readings to the physical meter.
  // A matching receipt and manual-collection revision have a single origin.
  if (physical[key] != null) sources.push(physical[`${key}Provider`] === CAMPAIGN_MANUAL_PROVIDER ? 'MANUAL' : 'TELEMETRY')
  return {declared, source: sourceLabel(sources)}
}

function readingOrigins(start, end, manual, physical, usePreviousClosing) {
  const opening = readingSource('opening', start, manual, physical)
  const closing = readingSource('closing', end, manual, physical)
  return {
    startSource: usePreviousClosing ? 'Fichier OUGC' : opening.source,
    endSource: closing.source,
    startDeclaredSource: opening.declared,
    endDeclaredSource: closing.declared,
    startDeclared: start != null && manual.opening != null,
    endDeclared: end != null && manual.closing != null,
    startObservedAt: start != null && physical.opening != null ? physical.first : null,
    endObservedAt: end != null && physical.closing != null ? physical.last : null
  }
}

function volumeIssue(manual, physical, start, end, volume) {
  // A change report can block all the receipts of a shared meter. Show the
  // reason only for a matching, submitted response in the selected area.
  const changed = Boolean(manual.changeReported ?? (manual.changed && manual.changeReason))
  const changeReason = changed ? manual.changeReason ?? null : null
  let shortRemark = null
  if (changed) shortRemark = 'Changement de compteur signalé'
  else if (volume == null && start != null && end != null && !manual.changed) {
    if (physical.hasPhysical && !physical.complete && physical.hasTelemetry) shortRemark = 'Télérelève incomplète'
    else if (manual.conflict || physical.conflict || new Prisma.Decimal(end).lt(start)) shortRemark = 'Index contradictoires'
    else if (physical.hasPhysical && !physical.complete) shortRemark = 'Publication incomplète'
    else shortRemark = 'Écart entre les index et les volumes publiés'
  }
  return {changed, changeReason, shortRemark}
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
    ...readingOrigins(start, end, manual, physical, usePreviousClosing),
    volume: excelDecimal(volume), allocatedVolume: excelDecimal(allocatedVolume), external: Boolean(physical.external),
    manualOnly: !physical.hasPhysical, ...volumeIssue(manual, physical, start, end, volume), remarks}
}

// The first Dropt prefill stored the source rows and checksum but omitted the
// date. Version 1 reads only column V, the previous campaign's closing index.
async function droptPreviousReadings(client, meterIds, zoneIds, dates, onlyWithAgencyPointId) {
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
        ${agencyPointFilter(onlyWithAgencyPointId)}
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

function declaredReadings(client, meterIds, zoneIds, dates, onlyWithAgencyPointId) {
  // Date-only declaration inputs are civil dates and have already been normalized to m³.
  return client.$queryRaw`
    WITH readings AS (
      SELECT c."compteurId", COALESCE(c.metadata->>'readingDate', to_char(v."periodStart", 'YYYY-MM-DD')) AS day,
        min(v.value) AS low, max(v.value) AS high,
        string_agg(DISTINCT COALESCE(declaration."dataSourceType"::text, 'NONE'), ',') AS sources,
        bool_or(c.metadata->'campaignMeterChangeBlocked' = 'true'::jsonb OR change.reported IS TRUE) AS changed,
        bool_or(change.reported IS TRUE) AS reported,
        string_agg(DISTINCT change.reason, E'\n' ORDER BY change.reason) AS reason
      FROM "Chunk" c JOIN "ChunkValue" v ON v."chunkId" = c.id
      JOIN "PointPrelevement" p ON p.id = c."pointPrelevementId" AND p."deletedAt" IS NULL AND p."flowType" = 'PRELEVEMENT'
      JOIN "Source" s ON s.id = c."sourceId"
      JOIN "Declaration" declaration ON declaration.id = s."declarationId" AND declaration."declarantUserId" = c."preleveurUserId"
      LEFT JOIN "CollectionResponse" response ON response."declarationId" = declaration.id AND response."firstSubmittedAt" IS NOT NULL
        AND response."exploitationId" = c."exploitationId" AND response."preleveurUserId" = c."preleveurUserId"
        AND EXISTS (SELECT 1 FROM "DeclarantPointPrelevement" e WHERE e.id = response."exploitationId"
          AND e."pointPrelevementId" = p.id AND e."declarantUserId" = response."preleveurUserId")
      LEFT JOIN LATERAL (
        SELECT true AS reported, CASE WHEN btrim(m->>'meterChangeReason') <> '' THEN m->>'meterChangeReason' END AS reason
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(response."submittedData"->'meters') = 'array'
          THEN response."submittedData"->'meters' ELSE '[]'::jsonb END) m
        WHERE m->>'compteurId' = c."compteurId"::text AND m->'meterChanged' = 'true'::jsonb
      ) change ON true
      WHERE c."compteurId" IN (${idsSql(meterIds)}) AND c."calculationStrategy" = 'GENERIC'
        ${agencyPointFilter(onlyWithAgencyPointId)}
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
      bool_or(reported) AS "changeReported", string_agg(DISTINCT reason, E'\n' ORDER BY reason) AS "changeReason",
      max(sources) FILTER (WHERE day = ${dates.start}) AS "openingSources",
      max(sources) FILTER (WHERE day = ${dates.end}) AS "closingSources",
      bool_or((low <> high OR low < 0) AND day = ${dates.start}) AS "startBlocked",
      bool_or((low <> high OR low < 0) AND day = ${dates.end}) AS "endBlocked"
    FROM ordered GROUP BY "compteurId"`
}

function publishedReadings(client, meterIds, zoneIds, dates, onlyWithAgencyPointId) {
  // Only current, admissible revisions can anchor an interval. Keep a chain of consecutive,
  // active publications and their accepted contributions; summing both receipts and meters
  // would double the same water. The snapshot also records shares outside the application.
  return client.$queryRaw`
    WITH readings AS (
      SELECT r."compteurId", r."observedAt", r."currentRevisionId", v.index, v.admissible, stream.provider,
        (r."observedAt" AT TIME ZONE 'Europe/Paris')::date AS day,
        lag(r."observedAt") OVER chronology AS previous,
        lead(r."observedAt") OVER chronology AS next,
        lead(r."currentRevisionId") OVER chronology AS "nextRevisionId",
        lead(v.admissible) OVER chronology AS "nextAdmissible",
        lead(v.index) OVER chronology AS "nextIndex"
      FROM "MeterReading" r LEFT JOIN "MeterReadingRevision" v ON v.id = r."currentRevisionId"
      LEFT JOIN "MeterStream" stream ON stream.id = v."streamId"
      WHERE r."compteurId" IN (${idsSql(meterIds)}) AND r."observedAt" >= (${dates.start}::date::timestamp AT TIME ZONE 'Europe/Paris')
        AND r."observedAt" < ((${dates.end}::date + 1)::timestamp AT TIME ZONE 'Europe/Paris')
      WINDOW chronology AS (PARTITION BY r."compteurId" ORDER BY r."observedAt")
    ), bounds AS (
      SELECT *, previous IS NULL AND day = ${dates.start}::date AS opening,
        next IS NULL AND day = ${dates.end}::date AS closing FROM readings
    ), meters AS (
      SELECT "compteurId", min("observedAt") FILTER (WHERE opening) AS first, max("observedAt") FILTER (WHERE closing) AS last,
        min(index) FILTER (WHERE admissible) AS minimum, bool_or(admissible IS NOT TRUE) AS conflict,
        min(index) FILTER (WHERE opening AND admissible) AS opening, min(index) FILTER (WHERE closing AND admissible) AS closing,
        min(provider) FILTER (WHERE opening AND admissible) AS "openingProvider",
        min(provider) FILTER (WHERE closing AND admissible) AS "closingProvider",
        bool_or(opening AND admissible IS NOT TRUE) AS "startBlocked",
        bool_or(closing AND admissible IS NOT TRUE) AS "endBlocked",
        bool_or(provider <> ${CAMPAIGN_MANUAL_PROVIDER}) AS "hasTelemetry"
      FROM bounds GROUP BY "compteurId"
    ), candidates AS (
      SELECT p.id, p."sourceId", p."compteurId", p."periodStart", p."periodEnd", p."physicalVolume", p."inScopeVolume",
        p."startRevisionId", p."endRevisionId",
        p."outOfScopeVolume" > 0 OR p."allocationSnapshot" @> '[{"inScope":false}]'::jsonb AS external
      FROM "MeterPublication" p JOIN meters m ON m."compteurId" = p."compteurId"
      WHERE p.active AND p."periodStart" < m.last AND p."periodEnd" > m.first
    ), shares AS (
      SELECT p.id, sum(v.volume) AS total, sum(v.volume) FILTER (WHERE z.visible) AS visible,
        bool_or(NOT z.visible) AS external,
        bool_and(c."sourceId" = p."sourceId" AND c."instructionStatus" IN ('AUTOMATICALLY_VALIDATED','VALIDATED')
          AND c."exploitationId" = a."exploitationId" AND c."pointPrelevementId" = e."pointPrelevementId"
          AND c."preleveurUserId" = e."declarantUserId" AND c."compteurId" = p."compteurId") AS valid
      FROM candidates p JOIN "MeterVolumeContribution" v ON v."publicationId" = p.id
      JOIN "ChunkValue" cv ON cv.id = v."chunkValueId" JOIN "Chunk" c ON c.id = cv."chunkId"
      JOIN "MeterAllocationVersion" av ON av.id = v."allocationVersionId" JOIN "MeterAllocation" a ON a.id = av."allocationId"
      JOIN "DeclarantPointPrelevement" e ON e.id = a."exploitationId"
      JOIN "PointPrelevement" point ON point.id = c."pointPrelevementId" JOIN "User" owner ON owner.id = c."preleveurUserId"
      CROSS JOIN LATERAL (SELECT point."deletedAt" IS NULL AND owner."deletedAt" IS NULL AND point."flowType" = 'PRELEVEMENT'
        ${onlyWithAgencyPointId ? Prisma.sql`AND NULLIF(btrim(point."waterAgencyInternalIdentifier"), '') IS NOT NULL` : Prisma.empty}
        AND EXISTS (SELECT 1 FROM "PointPrelevementZone" z WHERE z."pointPrelevementId" = point.id
          AND z."zoneId" IN (${idsSql(zoneIds)})) AS visible) z
      GROUP BY p.id
    ), intervals AS (
      SELECT p."compteurId", p."periodStart", p."periodEnd", p."physicalVolume",
        p.external OR shares.external AS external,
        shares.visible, COALESCE(
          s.status = 'COMPLETED' AND s."globalInstructionStatus" <> 'REJECTED'
          AND start.admissible AND start."nextAdmissible" AND start.next = p."periodEnd"
          AND start."currentRevisionId" = p."startRevisionId" AND start."nextRevisionId" = p."endRevisionId"
          AND shares.valid AND shares.total = p."inScopeVolume"
          AND start."nextIndex" - start.index = p."physicalVolume", false) AS valid,
        lag(p."periodEnd") OVER (PARTITION BY p."compteurId" ORDER BY p."periodStart", p.id) AS previous
      FROM candidates p LEFT JOIN shares ON shares.id = p.id
      JOIN "Source" s ON s.id = p."sourceId"
      LEFT JOIN readings start ON start."compteurId" = p."compteurId" AND start."observedAt" = p."periodStart"
    ), publication AS (
      SELECT "compteurId", min("periodStart") AS first, max("periodEnd") AS last,
        bool_and(valid AND (previous IS NULL OR previous = "periodStart")) AS continuous, bool_or(external) AS external,
        sum("physicalVolume") AS volume, sum(visible) AS allocated
      FROM intervals GROUP BY "compteurId"
    ), source_meters AS (
      SELECT "compteurId" FROM meters
      UNION SELECT "compteurId" FROM "MeterStream"
      WHERE "compteurId" IN (${idsSql(meterIds)}) AND enabled AND provider <> ${CAMPAIGN_MANUAL_PROVIDER}
        AND "activatedAt" < ((${dates.end}::date + 1)::timestamp AT TIME ZONE 'Europe/Paris')
    )
    SELECT sm."compteurId" AS "meterId", true AS "hasPhysical", m.first, m.last,
      m.minimum, m.conflict, m.opening, m.closing, m."openingProvider", m."closingProvider", m."startBlocked", m."endBlocked",
      COALESCE(m."hasTelemetry", true) AS "hasTelemetry",
      p.external, p.continuous AND m.first = p.first AND m.last = p.last AS complete, p.volume, p.allocated AS "allocatedVolume"
    FROM source_meters sm LEFT JOIN meters m ON m."compteurId" = sm."compteurId"
    LEFT JOIN publication p ON p."compteurId" = sm."compteurId"`
}

export async function getAgencyMeterFigures(client, meterIds, zoneIds, dates, onlyWithAgencyPointId = false) {
  const result = new Map()
  // Bound SQL parameters and keep historical telemetry aggregation in PostgreSQL.
  const batchSize = 1000
  for (let offset = 0; offset < meterIds.length; offset += batchSize) {
    const batch = meterIds.slice(offset, offset + batchSize)
    // The pinned export connection executes these reads on the same snapshot.
    // eslint-disable-next-line no-await-in-loop
    const manualRows = await declaredReadings(client, batch, zoneIds, dates, onlyWithAgencyPointId)
    // eslint-disable-next-line no-await-in-loop
    const physicalRows = await publishedReadings(client, batch, zoneIds, dates, onlyWithAgencyPointId)
    // eslint-disable-next-line no-await-in-loop
    const previous = await droptPreviousReadings(client, batch, zoneIds, dates, onlyWithAgencyPointId)
    const manual = new Map(manualRows.map(row => [row.meterId, row]))
    const physical = new Map(physicalRows.map(row => [row.meterId, row]))
    for (const id of batch) result.set(id, reconcileAgencyReadings(manual.get(id), physical.get(id), previous.get(id)))
  }
  return result
}
