import {Prisma} from '@prisma/client'
import {COLLECTION_CAMPAIGN_TYPE, DROPT_CAMPAIGN_SOURCE_ID} from '../validation/collection-campaigns.js'
import {CAMPAIGN_READING_DATES} from './campaign-readings.js'

export function indexAgencyReferences(rows) {
  return {
    byDebtor: Map.groupBy(rows, record => record.debtorNumber),
    bySiret: Map.groupBy(rows.filter(row => row.siret), record => record.siret),
    byCounting: Map.groupBy(rows, record => record.countingCode),
    bySerial: Map.groupBy(rows.filter(row => row.serialNumber), record => record.serialNumber)
  }
}

// The Dropt counting repair retained the two distinct OUGC and AEAG codes on the response.
// Only its published receipt can establish which physical meter the latter belongs to.
export async function loadPublishedDroptCountingCodes(client, zoneIds, dates, onlyWithAgencyPointId = false) {
  if (dates.start !== CAMPAIGN_READING_DATES[0] || dates.end !== CAMPAIGN_READING_DATES.at(-1)) return new Map()
  const zones = Prisma.join(zoneIds.map(id => Prisma.sql`${id}::uuid`))
  const rows = await client.$queryRaw`
    SELECT m.id, min(evidence.code) AS code, array_agg(DISTINCT e.id::text) AS "exploitationIds"
    FROM "CollectionCampaign" campaign JOIN "CollectionResponse" r ON r."campaignId" = campaign.id
    JOIN "DeclarantPointPrelevement" e ON e.id = r."exploitationId" AND e."declarantUserId" = r."preleveurUserId"
    JOIN "User" owner ON owner.id = e."declarantUserId" AND owner."deletedAt" IS NULL
    JOIN "PointPrelevement" point ON point.id = e."pointPrelevementId" AND point."deletedAt" IS NULL AND point."flowType" = 'PRELEVEMENT'
      AND (NOT ${onlyWithAgencyPointId}::boolean OR NULLIF(btrim(point."waterAgencyInternalIdentifier"), '') IS NOT NULL)
    JOIN "Declaration" d ON d.id = r."declarationId" AND d."declarantUserId" = r."preleveurUserId"
      AND d."withdrawnAt" IS NULL AND d."processingStatus" = 'COMPLETED'
    JOIN "Source" s ON s."declarationId" = d.id AND s.type = 'DECLARATION' AND s.status = 'COMPLETED' AND s."globalInstructionStatus" <> 'REJECTED'
    JOIN "Chunk" c ON c."sourceId" = s.id AND c."exploitationId" = e.id AND c."preleveurUserId" = owner.id
      AND c."pointPrelevementId" = point.id AND c."instructionStatus" IN ('AUTOMATICALLY_VALIDATED','VALIDATED')
      AND c."minDate" <= ${dates.end}::date AND c."maxDate" >= ${dates.start}::date
    JOIN "Compteur" m ON m.id = c."compteurId"
    CROSS JOIN LATERAL (SELECT r."submittedData"#>'{meters,0}' AS submitted, r."prefillData"#>'{meters,0}' AS proposed,
      NULLIF(btrim(r."prefillMetadata"#>>'{countingRepair,countingAeag}'), '') AS code) evidence
    WHERE campaign.type = ${COLLECTION_CAMPAIGN_TYPE} AND campaign."sourceId" = ${DROPT_CAMPAIGN_SOURCE_ID}
      AND r."publicationStatus" = 'PUBLISHED' AND r."firstSubmittedAt" IS NOT NULL
      AND r."prefillMetadata" @> '{"version":1,"countingRepair":{"version":1}}'::jsonb
      AND r."prefillMetadata"->>'sourceSha256' ~ '^[[:xdigit:]]{64}$'
      AND r."prefillMetadata"->>'sourceIndexDate' = to_char(${dates.start}::date - 1, 'YYYY-MM-DD')
      AND NULLIF(btrim(r."prefillMetadata"#>>'{countingRepair,countingOugc}'), '') = e."countingCode" AND evidence.code IS NOT NULL
      AND jsonb_typeof(r."submittedData"->'meters') = 'array' AND r."submittedData"#>'{meters,1}' IS NULL
      AND evidence.submitted->>'compteurId' = m.id::text AND NULLIF(btrim(evidence.submitted->>'serialNumber'), '') = m."serialNumber"
      AND coalesce(evidence.submitted->'meterChanged', 'false'::jsonb) = 'false'::jsonb
      AND NULLIF(btrim(evidence.submitted->>'meterChangeReason'), '') IS NULL
      AND r."prefillData"#>'{meters,1}' IS NULL
      AND coalesce(evidence.proposed->>'compteurId', m.id::text) = m.id::text
      AND coalesce(NULLIF(btrim(evidence.proposed->>'serialNumber'), ''), m."serialNumber") = m."serialNumber"
      AND EXISTS (SELECT 1 FROM "PointPrelevementZone" z WHERE z."pointPrelevementId" = point.id AND z."zoneId" IN (${zones}))
      AND NOT EXISTS (SELECT 1 FROM "PointPrelevementZone" z JOIN "AnnualAgencyReference" ref ON ref."zoneId" = z."zoneId"
        WHERE z."pointPrelevementId" = point.id AND z."zoneId" IN (${zones}) AND ref.year = extract(year FROM ${dates.end}::date))
    GROUP BY m.id HAVING count(DISTINCT evidence.code) = 1`
  return new Map(rows.map(row => [row.id, row]))
}

export async function loadAgencyReferences(client, year, zoneIds) {
  if (!zoneIds.length) return indexAgencyReferences([])
  const selectedZones = Prisma.join(zoneIds.map(id => Prisma.sql`${id}::uuid`))
  const records = await client.$queryRaw`
    SELECT r."zoneId", r."debtorNumber", r.siret, r."dossierNumber", r."countingCode", r."pointCode",
           r."serialNumber", r."meterType", r."flatRate", r."shared",
           EXISTS (
             SELECT 1 FROM "AnnualAgencyReference" other
             WHERE other."year" = r."year" AND other."zoneId" NOT IN (${selectedZones})
               AND other."debtorNumber" <> r."debtorNumber" AND r."serialNumber" <> ''
               AND other."serialNumber" = r."serialNumber"
               AND (other."countingCode" = r."countingCode" OR (r."pointCode" <> '' AND other."pointCode" = r."pointCode"))
               AND NOT EXISTS (
                 SELECT 1 FROM "AnnualAgencyReference" included
                 WHERE included."year" = r."year" AND included."zoneId" IN (${selectedZones})
                   AND included."debtorNumber" = other."debtorNumber" AND included."serialNumber" = r."serialNumber"
                   AND (included."countingCode" = r."countingCode" OR (r."pointCode" <> '' AND included."pointCode" = r."pointCode"))
               )
           ) AS "hasExternalDebtor"
    FROM "AnnualAgencyReference" r
    WHERE r."year" = ${year} AND r."zoneId" IN (${selectedZones})
    ORDER BY r."debtorNumber", r."dossierNumber", r."countingCode", r."pointCode", r."serialNumber"
  `
  return indexAgencyReferences(records)
}

export function matchAgencyReferences(references, {zoneIds, debtorNumber, countingCode, serialNumber, pointCode, siret}) {
  const agentRows = debtorNumber ? references.byDebtor.get(debtorNumber) : references.bySiret.get(siret)
  const candidates = (agentRows || []).filter(row => zoneIds.includes(row.zoneId)
    && !(row.pointCode && pointCode && row.pointCode !== pointCode)
    && !(row.serialNumber && serialNumber && row.serialNumber !== serialNumber)
    && (debtorNumber || (pointCode && row.pointCode === pointCode)))
  // A local OUGC number becomes an Agency counting number only after cross-checking it.
  const byCode = candidates.filter(row => row.countingCode === countingCode)
  const matches = byCode.length ? byCode : candidates.filter(row => serialNumber && pointCode
    && row.serialNumber === serialNumber && row.pointCode === pointCode)
  // Two dossiers can legitimately identify the same debtor and meter.
  for (const key of ['debtorNumber', 'countingCode', 'serialNumber', 'pointCode']) {
    if (new Set(matches.map(row => row[key]).filter(Boolean)).size > 1) return []
  }
  return matches
}

export function hasUnrepresentedAgencyDebtor(references, matches, debtorNumbers) {
  const visible = new Set(debtorNumbers)
  return matches.some(match => {
    if (match.hasExternalDebtor) return true
    const sameCode = references.byCounting.get(match.countingCode) || []
    const sameSerial = (references.bySerial.get(match.serialNumber) || []).filter(row => match.pointCode && row.pointCode === match.pointCode)
    return [...sameCode, ...sameSerial].some(row => row.zoneId === match.zoneId && !visible.has(row.debtorNumber))
  })
}

export function hasAgencyReferenceConflict(references, row) {
  // Called on unmatched links only. A matching meter code or serial corroborated by
  // a point in the annual workbook can indicate a different or ambiguous beneficiary.
  const sameCode = references.byCounting.get(row.countingCode) || []
  const sameSerial = references.bySerial.get(row.serialNumber) || []
  return [...sameCode, ...sameSerial]
    .some(candidate => row.zoneIds.includes(candidate.zoneId)
      && ((candidate.pointCode && row.pointCode === candidate.pointCode)
        || candidate.debtorNumber === row.debtorNumber
        || (row.siret && row.siret === candidate.siret)))
}
