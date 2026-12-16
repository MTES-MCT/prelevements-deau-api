import {Prisma} from '@prisma/client'
import {POINT_ORIGIN_LABELS} from '../constants/point-origins.js'
import {getCampaignAllocation} from './agency-export-allocations.js'
import {hasAgencyReferenceConflict, hasUnrepresentedAgencyDebtor, loadAgencyReferences, loadPublishedDroptCountingCodes, matchAgencyReferences} from './agency-export-reference.js'
import {getAgencyMeterFigures} from './agency-export-readings.js'

const unique = values => [...new Set(values.filter(value => value != null && value !== ''))].sort()

async function loadMeterLinks(client, zoneIds, dates, onlyWithAgencyPointId) {
  // Include declarations made before physical meter allocations were introduced. Use the
  // beneficiary and point recorded on the receipt, even if an exploitation has since changed.
  return client.$queryRaw`
    WITH zone_points AS (
      SELECT "pointPrelevementId" AS id, array_agg("zoneId"::text) AS zones
      FROM "PointPrelevementZone" WHERE "zoneId" IN (${Prisma.join(zoneIds.map(id => Prisma.sql`${id}::uuid`))})
      GROUP BY "pointPrelevementId"
    ), candidate_meters AS (
      SELECT a."compteurId" FROM zone_points z JOIN "DeclarantPointPrelevement" e ON e."pointPrelevementId" = z.id
      JOIN "MeterAllocation" a ON a."exploitationId" = e.id
      UNION SELECT c."compteurId" FROM zone_points z JOIN "Chunk" c ON c."pointPrelevementId" = z.id
      WHERE c."compteurId" IS NOT NULL AND c."minDate" <= ${dates.end}::date AND c."maxDate" >= ${dates.start}::date
    ), allocations AS (
      SELECT a."compteurId", e."pointPrelevementId", e."declarantUserId", e."countingCode", e.id AS "exploitationId",
        COALESCE(v."usageId", e."usageId") AS "usageId",
        CASE WHEN v.enabled AND v.percentage IS NOT NULL AND v."startDate" IS NOT NULL
          AND v.metadata->'allocationSnapshotValidated' = 'true'::jsonb
          THEN jsonb_build_object('id', v.id, 'key', a."sourceId", 'percent', trim_scale(v.percentage)::text,
            'from', greatest(v."startDate", e."startDate"::timestamp AT TIME ZONE 'Europe/Paris'),
            'until', least(v."endDate", (e."endDate"::date + 1)::timestamp AT TIME ZONE 'Europe/Paris'),
            'snapshot', v.metadata->'allocationSnapshot')
          END AS share,
        COALESCE(v.metadata->'allocationSnapshot' @> '[{"inScope":false}]'::jsonb, false) AS external,
        (e."startDate" IS NULL OR e."startDate" <= ${dates.end}::date)
          AND (v."startDate" < ((${dates.end}::date + 1)::timestamp AT TIME ZONE 'Europe/Paris')
            OR (v."startDate" IS NULL AND a."createdAt"::date <= ${dates.end}::date)) AS "inCampaign"
      FROM candidate_meters cm JOIN "MeterAllocation" a ON a."compteurId" = cm."compteurId"
      JOIN "DeclarantPointPrelevement" e ON e.id = a."exploitationId"
      LEFT JOIN "MeterAllocationVersion" v ON v."allocationId" = a.id
      WHERE (e."endDate" IS NULL OR e."endDate" >= ${dates.start}::date)
        AND (v."endDate" IS NULL OR v."endDate" > (${dates.start}::date::timestamp AT TIME ZONE 'Europe/Paris'))
    ), receipt_links AS (
      SELECT DISTINCT c."compteurId", c."pointPrelevementId", c."preleveurUserId" AS "declarantUserId", e."countingCode", e.id AS "exploitationId", c."usageId"
      FROM candidate_meters cm JOIN "Chunk" c ON c."compteurId" = cm."compteurId"
      JOIN "Source" s ON s.id = c."sourceId"
      LEFT JOIN "DeclarantPointPrelevement" e ON e.id = c."exploitationId"
        AND e."declarantUserId" = c."preleveurUserId" AND e."pointPrelevementId" = c."pointPrelevementId"
      WHERE c."compteurId" IS NOT NULL AND c."minDate" <= ${dates.end}::date AND c."maxDate" >= ${dates.start}::date
        AND s.status = 'COMPLETED' AND s."globalInstructionStatus" <> 'REJECTED' AND c."instructionStatus" <> 'REJECTED'
    ), links AS (
      SELECT * FROM allocations WHERE "inCampaign" OR share IS NOT NULL
      UNION ALL SELECT *, NULL::jsonb, false, true FROM receipt_links
    ), classified AS (
      -- Keep excluded links until scope is calculated: a shared meter must not become exclusive.
      SELECT l.*, z.zones, COALESCE(z.id IS NOT NULL AND u."deletedAt" IS NULL AND u.id IS NOT NULL
        AND p."deletedAt" IS NULL AND p."flowType" = 'PRELEVEMENT'
        AND (NOT ${onlyWithAgencyPointId}::boolean OR NULLIF(btrim(p."waterAgencyInternalIdentifier"), '') IS NOT NULL), false) AS visible
      FROM links l LEFT JOIN zone_points z ON z.id = l."pointPrelevementId"
      LEFT JOIN "User" u ON u.id = l."declarantUserId"
      LEFT JOIN "PointPrelevement" p ON p.id = l."pointPrelevementId"
    ), scope AS (
      SELECT "compteurId", bool_or(NOT visible OR external) AS partial FROM classified
      WHERE "inCampaign" GROUP BY "compteurId" HAVING bool_or(visible)
    )
    SELECT DISTINCT m.id AS "meterId", m."serialNumber", sc.partial OR EXISTS (
      SELECT 1 FROM "MeterStream" stream WHERE stream."compteurId" = m.id
        AND stream."activatedAt" < ((${dates.end}::date + 1)::timestamp AT TIME ZONE 'Europe/Paris')
        AND stream."allocationSnapshot" @> '[{"inScope":false}]'::jsonb
    ) AS partial, l.zones AS "zoneIds",
      p.id AS "pointId", NULLIF(btrim(p."waterAgencyInternalIdentifier"), '') AS "pointCode", p.name AS "pointName",
      p.nature::text AS nature, p."codeBSS", p."codeOPR",
      CASE WHEN usage.kind = 'SUB_USAGE' THEN parent.label ELSE usage.label END AS "usageLabel",
      ST_X(location.xy) AS x, ST_Y(location.xy) AS y, ST_SRID(location.xy) AS srid,
      p."communeName" AS commune, p."communeCode" AS insee, d."userId" AS "ownerId",
      COALESCE(NULLIF(d."socialReason", ''), concat_ws(' ', u."firstName", u."lastName")) AS "ownerName", d.siret,
      ARRAY(SELECT DISTINCT er."externalId" FROM "ExternalReference" er WHERE er."declarantUserId" = d."userId"
        AND er.kind = 'DECLARANT' AND er.provider = 'epidropt' AND er.scope = 'epidropt'
        AND er."externalId" NOT ILIKE 'siret:%' ORDER BY er."externalId") AS "debtorNumbers", l."countingCode", l."exploitationId", l.share, l."inCampaign"
    FROM classified l JOIN scope sc ON sc."compteurId" = l."compteurId"
    JOIN "Compteur" m ON m.id = l."compteurId" AND (m."deletedAt" IS NULL OR m."deletedAt"::date >= ${dates.start}::date)
    JOIN "PointPrelevement" p ON p.id = l."pointPrelevementId" JOIN "Declarant" d ON d."userId" = l."declarantUserId"
    JOIN "User" u ON u.id = d."userId"
    LEFT JOIN "SandreWaterUse" usage ON usage.id = l."usageId"
    LEFT JOIN "SandreWaterUse" parent ON parent.id = usage."parentId"
    CROSS JOIN LATERAL (
      SELECT CASE
        WHEN p.coordinates IS NULL OR ST_IsEmpty(p.coordinates) THEN NULL
        WHEN COALESCE(NULLIF(btrim(p."communeCode"), '') !~ '^(97|98)', p.coordinates && ST_MakeEnvelope(-6, 41, 10, 52, 4326))
          THEN ST_Transform(p.coordinates, 2154)
        ELSE p.coordinates END AS xy
    ) location
    WHERE l.visible ORDER BY "meterId", "pointId", "ownerId"`
}

function ensureItem(items, id, fields) {
  if (!items.has(id)) items.set(id, {id, ...fields})
  return items.get(id)
}

function resolveBeneficiary(row, references) {
  const candidates = row.debtorNumbers.length ? row.debtorNumbers : [null]
  const matches = candidates.flatMap(debtorNumber => matchAgencyReferences(references, {...row, debtorNumber}))
  const numbers = unique(matches.map(ref => ref.debtorNumber))
  if (numbers.length === 1) return {...row, debtorNumber: numbers[0], matches}
  return {...row, debtorNumber: candidates.length === 1 ? candidates[0] : null, matches: []}
}

function addRelations(rows, owners, points) {
  for (const row of rows) {
    const owner = ensureItem(owners, row.ownerId, {debtorNumber: [], name: row.ownerName, siret: row.siret, dossierNumbers: []})
    owner.debtorNumber = unique([...owner.debtorNumber, row.debtorNumber])
    owner.dossierNumbers = unique([...owner.dossierNumbers, ...row.matches.map(ref => ref.dossierNumber)])
    const point = ensureItem(points, row.pointId, {
      agencyPointCode: row.pointCode, name: row.pointName, commune: row.commune, insee: row.insee,
      origin: POINT_ORIGIN_LABELS[row.nature] ?? null, codeBSS: row.codeBSS, codeOPR: row.codeOPR,
      x: row.x, y: row.y, coordinateSystem: row.srid === 2154 ? 'Lambert-93 (m)' : row.srid === 4326 ? 'WGS84 (°)' : null,
      meterIds: [], countingCodes: [], sirets: [], usages: []
    })
    point.sirets = unique([...point.sirets, row.siret?.trim()])
    point.usages = unique([...point.usages, row.usageLabel])
    point.countingCodes = [...new Set([...point.countingCodes, ...row.countingCodes])]
    if (!point.meterIds.includes(row.meterId)) point.meterIds.push(row.meterId)
  }
}

function sharingStatus(rows, refs, exclusive, external) {
  if (external || new Set(rows.map(row => row.ownerId)).size > 1 || refs.some(ref => ref.shared)) return true
  return refs.some(ref => ref.shared === false) || exclusive ? false : null
}

function meterAgencyIdentity(rows, references, campaignCountingCode) {
  const refs = rows.flatMap(row => row.matches)
  const ambiguous = rows.some(row => !row.matches.length && hasAgencyReferenceConflict(references, row))
  const countingCodes = unique(refs.map(ref => ref.countingCode))
  const fallback = !ambiguous && refs.length === 0 ? campaignCountingCode : null
  if (fallback) countingCodes.push(fallback.code)
  // A shared meter can have different codes for each point and beneficiary.
  for (const row of rows) {
    const codes = row.matches.map(ref => ref.countingCode)
    if (fallback?.exploitationIds.includes(row.exploitationId)) codes.push(fallback.code)
    row.countingCodes = [...new Set([...codes, row.countingCode?.trim()].filter(Boolean))]
  }
  return {refs, ambiguous, countingCodes, dossierNumbers: unique(refs.map(ref => ref.dossierNumber))}
}

function agencyMeter(rows, references, totals, {dates, datedLinks, campaignCountingCode}) {
  const {refs, ambiguous, countingCodes, dossierNumbers} = meterAgencyIdentity(rows, references, campaignCountingCode)
  const types = unique(refs.map(ref => ref.meterType))
  if (types.length === 1 && types[0] === 'non-volumetric') return null

  const debtorNumbers = unique(rows.map(row => row.debtorNumber))
  const sirets = unique(rows.map(row => row.siret?.trim()))
  const exploitationCountingCodes = unique(rows.map(row => row.countingCode?.trim()))
  const {serialNumber, meterId} = rows[0]
  const sharedOwners = new Set(rows.map(row => row.ownerId)).size > 1
  const reportedShared = refs.some(ref => ref.shared)
  const external = rows[0].partial || totals.external || (reportedShared && !sharedOwners)
    || hasUnrepresentedAgencyDebtor(references, refs, debtorNumbers)
  const allocation = getCampaignAllocation(datedLinks, dates, totals)
  const {exclusive, allocations} = allocation
  const shared = sharingStatus(rows, refs, exclusive, external)
  const uncertainType = types.includes('non-volumetric') || refs.some(ref => ref.flatRate)
  const reasons = agencyRemarks({rows, refs, types, serialNumber, dossierNumbers, countingCodes, shared, allocations, external})
  if (ambiguous) reasons.push('Rattachement au compteur ambigu. Index physiques masqués.')
  const ownReceipts = totals.manualOnly && new Set(rows.map(row => row.pointId)).size === 1
  const figures = visibleFigures(totals, allocation, reasons, {
    uncertainType, restricted: external || ambiguous, annualAccess: shared !== null || ownReceipts
  })
  return {meterId, serialNumber, countingCodes, exploitationCountingCodes, dossierNumbers, debtorNumbers, sirets, shared, allocations,
    startDate: dates.start, endDate: dates.end, ...figures, remark: reasons.join(' ')}
}

// An individual declaration can be visible even when the matching physical reading is not.
function visibleReading(index, covered, declared, source, declaredSource) {
  if (index == null || (!covered && !declared)) return {index: null, source: null}
  return {index, source: covered ? source : declaredSource}
}

function visibleVolumeRemark(totals, startIndex, endIndex, annualAccess) {
  if (totals.changed) return totals.shortRemark
  if (startIndex == null || endIndex == null) return null
  return !annualAccess && totals.volume != null ? 'Répartition incomplète sur la campagne' : totals.shortRemark
}

function visibleFigures(totals, allocation, reasons, {uncertainType, restricted, annualAccess}) {
  if (uncertainType || restricted) {
    // Only the publication itself can establish the authorized part of a shared volume.
    const volume = !uncertainType && totals.external ? totals.allocatedVolume : null
    return {startIndex: null, endIndex: null, startIndexDate: null, startSource: null, endSource: null,
      changeReason: null, shortRemark: null, volume}
  }
  // A reading can be visible on its own date without proving a full year of allocations.
  const start = visibleReading(totals.startIndex, annualAccess || allocation.startCovered || totals.startIndexDate != null,
    totals.startDeclared, totals.startSource, totals.startDeclaredSource)
  const end = visibleReading(totals.endIndex, annualAccess || allocation.endCovered,
    totals.endDeclared, totals.endSource, totals.endDeclaredSource)
  if (totals.startIndex != null && start.index == null) reasons.push('Répartition inconnue à la date du relevé de début.')
  if (totals.endIndex != null && end.index == null) reasons.push('Répartition inconnue à la date du relevé de fin.')
  if (!annualAccess && totals.volume != null) reasons.push('Volume non attribuable sur toute la campagne.')
  reasons.push(...totals.remarks)
  return {
    startIndex: start.index, endIndex: end.index, startIndexDate: start.index == null ? null : totals.startIndexDate,
    startSource: start.source, endSource: end.source, changeReason: totals.changeReason ?? null,
    shortRemark: visibleVolumeRemark(totals, start.index, end.index, annualAccess),
    volume: annualAccess ? totals.volume : null
  }
}

function agencyRemarks({rows, refs, types, serialNumber, dossierNumbers, countingCodes, shared, allocations, external}) {
  const reasons = []
  if (rows.some(row => !row.debtorNumber)) reasons.push('Numéro de redevable à vérifier.')
  if (!serialNumber) reasons.push('Numéro de série manquant.')
  if (rows.some(row => !row.matches.length) || !dossierNumbers.length || !countingCodes.length) {
    reasons.push('Référence Agence incomplète.')
  }
  if (!refs.length && countingCodes.length) reasons.push('Code de comptage Agence issu de la campagne Dropt.')
  if (shared === null) reasons.push('Partage à vérifier.')
  if (shared && !allocations.length) reasons.push('Clé de répartition à vérifier.')
  if (external) reasons.push('Partage hors périmètre ou incomplet. Seules les parts publiées des bénéficiaires autorisés sont exportées.')
  if (types.includes('non-volumetric')) reasons.push('Types de compteur contradictoires dans le référentiel.')
  if (refs.some(ref => ref.flatRate)) reasons.push('Comptage au forfait à vérifier.')
  return reasons
}

export async function getAgencyExportRows({client, zoneIds, year, onlyWithAgencyPointId = false}) {
  const dates = {start: `${year - 1}-11-01`, end: `${year}-10-31`}
  const owners = new Map()
  const points = new Map()
  const compteurs = []
  if (zoneIds.length === 0) return {preleveurs: [], compteurs, points: []}

  const links = await loadMeterLinks(client, zoneIds, dates, onlyWithAgencyPointId)
  const meters = Map.groupBy(links, row => row.meterId)
  const references = await loadAgencyReferences(client, year, zoneIds)
  const campaignCountingCodes = await loadPublishedDroptCountingCodes(client, zoneIds, dates, onlyWithAgencyPointId)
  const figures = await getAgencyMeterFigures(client, [...meters.keys()], zoneIds, dates, onlyWithAgencyPointId)
  for (const [meterId, links] of meters) {
    const datedLinks = links.map(row => resolveBeneficiary(row, references))
    // Later versions establish whether a key continues after closing. All other
    // columns and relationships describe only the links present in this campaign.
    const rows = datedLinks.filter(row => row.inCampaign)
    const meter = agencyMeter(rows, references, figures.get(meterId), {dates, datedLinks, campaignCountingCode: campaignCountingCodes.get(meterId)})
    if (!meter) continue
    compteurs.push(meter)
    addRelations(rows, owners, points)
  }
  return {preleveurs: [...owners.values()], compteurs, points: [...points.values()]}
}
