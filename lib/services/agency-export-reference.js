import {Prisma} from '@prisma/client'

export function indexAgencyReferences(rows) {
  return {
    byDebtor: Map.groupBy(rows, record => record.debtorNumber),
    bySiret: Map.groupBy(rows.filter(row => row.siret), record => record.siret),
    byCounting: Map.groupBy(rows, record => record.countingCode),
    bySerial: Map.groupBy(rows.filter(row => row.serialNumber), record => record.serialNumber)
  }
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
