import {Prisma} from '@prisma/client'
import createHttpError from 'http-errors'
import {resolveEstablishment, resolvePoint, resolveExploitation, pointSlug} from './referential.js'
import {reconcileMeasures} from './measurements.js'

function tally(actions) {
  const counts = {}
  for (const action of actions) counts[action] = (counts[action] ?? 0) + 1
  return counts
}

function unprocessedMeasures(point, report, reason) {
  return (point.measures ?? []).map(row => ({code: report.code, point: report.name, pointId: report.pointId ?? null,
    exploitationId: report.exploitationId ?? null, flowType: point.flowType, metric: row.type, meter: row.meter ?? null,
    ...(row.dailyRatePeriod && {dailyRatePeriod: row.dailyRatePeriod}),
    start: row.start, end: row.end, unit: row.unit, gidafValue: `${row.value}`, peValues: [], action: 'blocked', reason}))
}

function collisions(point, incoming) {
  const others = incoming.filter(sibling => sibling !== point)
  const key = text => text.normalize('NFKC').trim().toLocaleLowerCase('fr')
  return {
    duplicateName: others.some(sibling => key(sibling.name) === key(point.name)),
    duplicatedBss: Boolean(point.identifiers?.codeBSS && others.some(sibling => sibling.identifiers?.codeBSS === point.identifiers.codeBSS)),
    duplicatedSlug: others.some(sibling => pointSlug(sibling.name) === pointSlug(point.name))
  }
}

async function reconcilePoint(tx, input) {
  const {site, point, establishment, incoming, apply, year} = input
  const declarantId = establishment.declarantId
  const {duplicateName, duplicatedBss, duplicatedSlug} = collisions(point, incoming)
  const refusal = establishment.reason ?? (duplicateName ? 'DUPLICATE_POINT_NAME' : null)
  const report = refusal
    ? {code: site.code, name: `${site.code} - ${point.name}`, flowType: point.flowType, pointId: null, action: 'blocked', reason: refusal}
    : await resolvePoint(tx, {site, point, declarantId, apply, duplicatedBss, duplicatedSlug})
  const exploitation = report.reason ? {action: 'blocked', reason: report.reason} : await resolveExploitation(tx, {declarantId, ...report, year, apply})
  const entry = {...report, exploitationId: exploitation.exploitationId ?? null, exploitationAction: exploitation.action,
    ...(exploitation.reason && {reason: exploitation.reason}), ...(exploitation.candidates && {exploitationCandidates: exploitation.candidates}), detail: point.detail ?? []}
  const reason = entry.reason ?? (point.reliable === false ? 'UNRELIABLE_POINT_SERIES' : null)
  if (reason) return {entry, measures: unprocessedMeasures(point, entry, reason), issue: {code: reason, message: 'Rapprochement ou valeurs du point à vérifier.', point: entry.name}}
  const measures = await reconcileMeasures(tx, {site, point, resolved: report, exploitation, declarantId, year, apply})
  return {entry, measures}
}

async function reconcileSiteIdentity(tx, registrySite, workbook, {apply, zoneId}) {
  if (workbook && workbook.code !== registrySite.code) throw new Error('Le code du classeur GIDAF diffère du code établissement demandé.')
  const site = {...registrySite, name: registrySite.name || workbook?.name || null, siret: registrySite.siret || workbook?.siret || null}
  if (registrySite.siret && workbook?.siret && registrySite.siret !== workbook.siret) {
    return {site, establishment: {code: site.code, siret: site.siret, name: site.name, declarantId: null, action: 'blocked', reason: 'GIDAF_SIRET_CONFLICT'}}
  }
  if (apply) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('gidaf-pdo-establishment'), hashtext(${site.code}))`
    if (site.siret) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('gidaf-pdo-siret'), hashtext(${site.siret}))`
  }
  const establishment = await resolveEstablishment(tx, site, {apply, zoneId})
  return {site, establishment}
}

/** Runs inside one caller-owned transaction. A simulation performs SELECTs only. */
export async function reconcileEstablishment(tx, {site, workbook, year, zoneId, apply = false}) {
  const target = await reconcileSiteIdentity(tx, site, workbook, {apply, zoneId})
  const {establishment} = target
  site = target.site
  const issues = [...(workbook?.issues ?? [])]
  if (establishment.reason) issues.push({code: establishment.reason, message: 'Identité de l’établissement à vérifier.', candidates: establishment.candidates})
  const points = [], measures = []
  const incoming = workbook?.points ?? []
  for (const point of incoming) {
    const result = await reconcilePoint(tx, {site, point, establishment, incoming, apply, year})
    points.push(result.entry)
    measures.push(...result.measures)
    if (result.issue) issues.push(result.issue)
  }
  const counts = {establishments: tally([establishment.action]), points: tally(points.map(row => row.action)),
    exploitations: tally(points.map(row => row.exploitationAction)), measures: tally(measures.map(row => row.action))}
  return {establishment, points, measures, issues, counts}
}

export async function reconcileGidafSite(client, input) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await client.$transaction(async tx => {
        if (!input.apply) await tx.$executeRaw`SET TRANSACTION READ ONLY`
        if (input.verifySiteLocation) {
          const [current] = await tx.$queryRaw`SELECT 1 FROM "Zone" WHERE id = ${input.zoneId}::uuid
            AND ST_Covers(coordinates, ST_SetSRID(ST_MakePoint(${input.site.longitude}::float8, ${input.site.latitude}::float8), 4326))`
          if (!current) throw createHttpError(403, 'L’établissement ne se trouve plus dans la zone.')
        }
        return reconcileEstablishment(tx, input)
      }, {isolationLevel: input.apply ? 'Serializable' : 'RepeatableRead', timeout: 120_000})
    } catch (error) {
      if (!input.apply || !['P2034', 'P2002'].includes(error.code) || attempt >= 2) throw error
    }
  }
}

// Previously published values may appear against several new rows when a monthly
// total becomes daily values. Subtract each replaced measurement only once.
export function volumeImpact(measures) {
  const prior = new Map()
  let incoming = new Prisma.Decimal(0)
  for (const row of measures) {
    if (row.metric !== 'volume' || !['created', 'updated'].includes(row.action)) continue
    incoming = incoming.plus(row.gidafValue)
    for (const old of row.peValues) prior.set(old.id, old.value)
  }
  const replaced = [...prior.values()].reduce((sum, value) => sum.plus(value), new Prisma.Decimal(0))
  return {incoming: incoming.toNumber(), replaced: replaced.toNumber(), difference: incoming.minus(replaced).toNumber()}
}

export function volumeImpactByFlow(measures) {
  return Object.fromEntries(['PRELEVEMENT', 'REJET'].map(flow => [flow, volumeImpact(measures.filter(row => row.flowType === flow))]))
}
