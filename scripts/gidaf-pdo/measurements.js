import {randomUUID} from 'node:crypto'
import {Prisma} from '@prisma/client'
import {normalizeMetricTypeCode} from '../../lib/constants/metric-type-codes.js'
import {refreshReplacedSourcesAfterConflict} from '../../lib/services/chunk-value-conflicts.js'
import {lockPointForReconstruction} from '../../lib/services/volumes-from-index.js'
import {provider, importId} from './referential.js'

const day = 86_400_000
const utcDate = value => new Date(value).toISOString().slice(0, 10)
const validUnit = unit => ['m3', 'm³'].includes(unit)

async function existingValues(tx, pointId, year) {
  const first = new Date(Date.UTC(year, 0, 1))
  const next = new Date(Date.UTC(year + 1, 0, 1))
  const rows = await tx.$queryRaw`
    SELECT v.id, v."chunkId", c."sourceId", c."flowType", c."exploitationId", COALESCE(c."preleveurUserId",d."declarantUserId", api."declarantUserId") AS "preleveurUserId",
      v."metricTypeCode", v.unit, v.value, v.frequency, v."valueKind", v."periodStart", v."periodEnd", v.metadata->'dailyRatePeriod' AS "dailyRatePeriod",
      c."compteurId", s.type AS "sourceType", s.metadata->>'provider' AS provider, s.metadata->>'connector' AS connector,
      d.type AS "declarationType", d.code AS "declarationCode", d."importSourceId" AS "legacySourceId",
      coalesce(c.metadata->>'meter', m."serialNumber", m.identifier) AS meter
    FROM "Chunk" c JOIN "ChunkValue" v ON v."chunkId"=c.id JOIN "Source" s ON s.id=c."sourceId"
      LEFT JOIN "Declaration" d ON d.id=s."declarationId" LEFT JOIN "ApiImport" api ON api.id=s."apiImportId" LEFT JOIN "Compteur" m ON m.id=c."compteurId"
    WHERE c."pointPrelevementId"=${pointId}::uuid AND c."instructionStatus" <> 'REJECTED' AND s.status='COMPLETED'
      AND v."metricTypeCode" IN ('volume', 'volume prélevé', 'volume rejeté', 'index', 'relevé d''index')
      AND v."periodEnd">=${first} AND v."periodStart"<${next}
    ORDER BY v."periodStart", v."periodEnd", v.id`
  return rows.map(row => ({...row, type: normalizeMetricTypeCode(row.metricTypeCode),
    start: utcDate(row.periodStart), end: utcDate(row.periodEnd > row.periodStart ? row.periodEnd.getTime() - 1 : row.periodEnd)}))
}

const overlaps = (a, b) => a.start <= b.end && b.start <= a.end
function sameObservation(existing, incoming, context) {
  const {periodStart, periodEnd} = times({...incoming, metric: incoming.type})
  if (+existing.periodStart !== +periodStart || +existing.periodEnd !== +periodEnd) return false
  if (existing.exploitationId !== context.exploitationId || existing.preleveurUserId !== context.declarantId) return false
  const sameMeter = context.compteurId ? existing.compteurId === context.compteurId : !existing.compteurId && !existing.meter
  if (!sameMeter) return false
  return validUnit(existing.unit) && validUnit(incoming.unit) && new Prisma.Decimal(existing.value).equals(incoming.value)
}

function formatExisting(row) {
  return {id: row.id, chunkId: row.chunkId, sourceId: row.sourceId, source: row.provider ?? row.connector ?? row.declarationType ?? row.sourceType,
    declarantId: row.preleveurUserId, exploitationId: row.exploitationId, meter: row.meter, compteurId: row.compteurId, periodStart: row.periodStart.toISOString(), periodEnd: row.periodEnd.toISOString(),
    declarationCode: row.declarationCode, legacySourceId: row.legacySourceId, value: row.value.toString(), unit: row.unit, start: row.start, end: row.end}
}

function fullyCovered(previous, incoming) {
  let cursor = Date.parse(previous.start)
  for (const row of incoming) {
    if (!overlaps(previous, row)) continue
    if (Date.parse(row.start) > cursor) return false
    cursor = Math.max(cursor, Date.parse(row.end) + day)
  }
  return cursor > Date.parse(previous.end)
}

// A revision may change daily to monthly resolution (or back). Treat all intersecting periods as
// one group so a partial file cannot delete a whole historical month or double-count some days.
function periodGroups(incoming, existing) {
  const sorted = [...incoming.map(row => ({incoming: true, row})), ...existing.map(row => ({incoming: false, row}))]
    .sort((a, b) => a.row.start.localeCompare(b.row.start) || b.row.end.localeCompare(a.row.end))
  const groups = []
  for (const item of sorted) {
    let last = groups.at(-1)
    if (!last || item.row.start > last.end) {
      last = {end: item.row.end, incoming: [], existing: []}
      groups.push(last)
    }
    if (item.row.end > last.end) last.end = item.row.end
    last[item.incoming ? 'incoming' : 'existing'].push(item.row)
  }
  return groups.filter(group => group.incoming.length)
}

function decisions(group, context) {
  const {code, pointId, name, sourceId, exploitationId, declarantId, exploitation} = context
  const owned = row => row.provider === provider && row.sourceId === sourceId && row.exploitationId === exploitationId && row.preleveurUserId === declarantId
  const prior = group.existing.filter(owned)
  const foreign = group.existing.filter(row => !owned(row))
  const meterIssue = context.meterIssue ?? group.incoming.map(row => context.conflicts.get(row)).find(Boolean)
  const gap = prior.some(row => !fullyCovered(row, group.incoming))
  const dateConflict = group.incoming.some(row => (exploitation.startDate && row.start < utcDate(exploitation.startDate)) || (exploitation.endDate && row.end > utcDate(exploitation.endDate)))
  return group.incoming.map(row => {
    const hits = group.existing.filter(old => overlaps(old, row))
    const identical = hits.length === 1 && sameObservation(hits[0], row, context)
    const info = {code, point: name, flowType: context.point.flowType, pointId, exploitationId, metric: row.type, meter: row.meter ?? null,
      ...(row.dailyRatePeriod && {dailyRatePeriod: row.dailyRatePeriod}),
      compteurId: context.compteurId, start: row.start, end: row.end, unit: row.unit, gidafValue: `${row.value}`, peValues: hits.map(formatExisting)}
    if (meterIssue) return {...info, action: 'blocked', reason: meterIssue}
    if (dateConflict) return {...info, action: 'blocked', reason: 'OUTSIDE_EXPLOITATION_PERIOD'}
    if (foreign.length) {
      if (identical && !owned(hits[0])) return {...info, action: 'matched', reason: 'SAME_VALUE_FROM_OTHER_SOURCE'}
      return {...info, action: 'blocked', reason: 'OTHER_SOURCE_OVERLAP'}
    }
    if (gap) return {...info, action: 'blocked', reason: 'INCOMPLETE_PERIOD_REPLACEMENT'}
    if (identical && row.dailyRatePeriod?.start === hits[0].dailyRatePeriod?.start && row.dailyRatePeriod?.end === hits[0].dailyRatePeriod?.end) {
      return {...info, action: 'unchanged', reason: 'SAME_PDO_VALUE'}
    }
    return {...info, action: hits.length ? 'updated' : 'created', reason: hits.length ? 'PDO_REVISION' : 'NEW_VALUE'}
  })
}

function times(row) {
  const periodStart = new Date(row.start)
  const periodEnd = row.metric === 'index' ? periodStart : new Date(Date.parse(row.end) + day)
  const nextMonth = new Date(Date.UTC(periodStart.getUTCFullYear(), periodStart.getUTCMonth() + 1, 1))
  let frequency = row.metric === 'index' ? 'instant' : 'irregular'
  if (row.metric === 'volume' && row.start === row.end) frequency = '1 day'
  else if (row.metric === 'volume' && periodStart.getUTCDate() === 1 && +periodEnd === +nextMonth) frequency = '1 month'
  return {periodStart, periodEnd, frequency}
}

async function publish(tx, edits, existing, context) {
  const {sourceId, seriesKey, year, pointId, name, code, declarantId, exploitationId, exploitation, point} = context
  const {metric, meter, compteurId} = edits[0]
  const apiImportId = importId('apiImport', seriesKey)
  const metadata = {provider, connector: provider, code, year, meter, metric}
  const source = await tx.source.findUnique({where: {id: sourceId}})
  if (source && (source.metadata?.provider !== provider || source.apiImportId !== apiImportId)) throw new Error('La source GIDAF PDO cible ne correspond pas au registre d’import.')
  if (!source) {
    await tx.apiImport.create({data: {id: apiImportId, declarantUserId: declarantId, status: 'COMPLETED', processedAt: new Date(), rawPayload: metadata}})
    await tx.source.create({data: {id: sourceId, apiImportId, type: 'API', status: 'COMPLETED', globalInstructionStatus: 'VALIDATED', metadata}})
  }
  const minDate = new Date(edits.map(row => row.start).sort()[0])
  const maxDate = new Date(edits.map(row => row.end).sort().at(-1))
  const identity = {sourceId_seriesKey: {sourceId, seriesKey}}
  const previous = await tx.chunk.findUnique({where: identity, select: {id: true, minDate: true, maxDate: true}})
  const chunk = previous ?? await tx.chunk.create({data: {sourceId, seriesKey, pointPrelevementId: pointId, exploitationId,
    preleveurUserId: declarantId, pointPrelevementName: name, flowType: point.flowType, compteurId, autoCalculateVolumes: false,
    usageId: exploitation.usageId, usageRole: 'PRIMARY', attributedUsageId: exploitation.usageId, instructionStatus: 'AUTOMATICALLY_VALIDATED',
    minDate, maxDate, metadata}})
  if (previous && (minDate < previous.minDate || maxDate > previous.maxDate)) {
    await tx.chunk.update({where: {id: chunk.id}, data: {minDate: minDate < previous.minDate ? minDate : previous.minDate, maxDate: maxDate > previous.maxDate ? maxDate : previous.maxDate}})
  }
  const ids = new Map(edits.map(row => [row, randomUUID()]))
  const replacedIds = new Set(edits.flatMap(row => row.peValues.map(v => v.id)))
  const history = existing.filter(row => replacedIds.has(row.id)).map(old => {
    const replacements = edits.filter(row => overlaps(old, row)).map(row => ids.get(row))
    return {replacedChunkValueId: old.id, replacedChunkId: old.chunkId, replacedSourceId: old.sourceId, replacementChunkValueId: replacements[0],
      replacementChunkId: chunk.id, replacementSourceId: sourceId, pointPrelevementId: pointId, metricTypeCode: old.metricTypeCode,
      unit: old.unit, frequency: old.frequency, periodStart: old.periodStart, periodEnd: old.periodEnd, valueKind: old.valueKind, value: old.value,
      conflictPolicy: 'GIDAF_PDO_REVISION', metadata: {code, year, replacements, ...(old.dailyRatePeriod && {dailyRatePeriod: old.dailyRatePeriod, sourceUnit: 'm3/j', parameterCode: '1552'})}}
  })
  if (history.length) {
    await tx.chunkValueReplacement.createMany({data: history})
    await tx.chunkValue.deleteMany({where: {chunkId: chunk.id, id: {in: [...replacedIds]}}})
  }
  await tx.chunkValue.createMany({data: edits.map(row => ({id: ids.get(row), chunkId: chunk.id, metricTypeCode: row.metric,
    unit: 'm³', valueKind: 'DECLARED', value: row.gidafValue, ...times(row), metadata: {provider, meter, ...(row.metric === 'index' && {nativeTemporal: true}),
      ...(row.dailyRatePeriod && {dailyRatePeriod: row.dailyRatePeriod, sourceUnit: 'm3/j', parameterCode: '1552'})}}))})
  await refreshReplacedSourcesAfterConflict([sourceId], tx)
}

async function resolveMeter(tx, {meter, type, exploitationId, declarantId, pointId}) {
  if (!meter) return {compteurId: null, meterIssue: type === 'index' ? 'METER_NOT_IDENTIFIED' : null}
  const candidates = await tx.compteur.findMany({where: {deletedAt: null, AND: [
    {OR: [{serialNumber: meter}, {identifier: meter}]},
    {OR: [{meterAllocations: {some: {exploitationId}}}, {chunks: {some: {pointPrelevementId: pointId, OR: [
      {exploitationId}, {exploitationId: null, preleveurUserId: declarantId}
    ]}}}]}
  ]}, select: {id: true}})
  if (candidates.length === 1) return {compteurId: candidates[0].id}
  return {compteurId: null, meterIssue: candidates.length ? 'AMBIGUOUS_METER' : 'METER_NOT_IDENTIFIED'}
}

async function resolveSeries(tx, measures, context) {
  const groups = Map.groupBy(measures, row => JSON.stringify([row.type, row.meter ?? null]))
  return Promise.all(Array.from(groups.values(), async group => {
    const {type, meter} = group[0]
    const identity = await resolveMeter(tx, {...context, type, meter})
    const {code, pointId, exploitationId, year} = context
    const seriesKey = JSON.stringify([code, pointId, exploitationId, year, type, identity.compteurId])
    return {type, measures: group, ...identity, sourceId: importId('source', seriesKey), seriesKey}
  }))
}

function conflictingCoverage(first, second) {
  if (first.measure.type !== second.measure.type || first.measure.meter === second.measure.meter) return null
  if (first.measure.type === 'volume' && Boolean(first.measure.meter) !== Boolean(second.measure.meter)) return 'AGGREGATE_METER_OVERLAP'
  if (first.compteurId && first.compteurId === second.compteurId) return 'METER_ALIAS_OVERLAP'
  return null
}

function incomingConflicts(series) {
  const conflicts = new Map()
  if (series.length === 1) return conflicts
  const entries = series.flatMap(({measures, compteurId}) => measures.map(measure => ({measure, compteurId})))
  entries.sort((a, b) => a.measure.start.localeCompare(b.measure.start))
  let active = []
  for (const entry of entries) {
    active = active.filter(prior => prior.measure.end >= entry.measure.start)
    for (const prior of active) {
      const reason = conflictingCoverage(entry, prior)
      if (reason) {
        conflicts.set(prior.measure, reason)
        conflicts.set(entry.measure, reason)
      }
    }
    active.push(entry)
  }
  return conflicts
}

export async function reconcileMeasures(tx, {site, point, resolved, exploitation, declarantId, year, apply}) {
  const {pointId, name} = resolved
  if (!point.measures?.length) return []
  if (apply) await lockPointForReconstruction(tx, pointId)
  const rows = await existingValues(tx, pointId, year)
  const context = {code: site.code, year, pointId, name, point, exploitation, exploitationId: exploitation.exploitationId, declarantId}
  const series = await resolveSeries(tx, point.measures, context)
  const conflicts = incomingConflicts(series)
  const reports = []
  for (const current of series) {
    const {type, compteurId, measures} = current
    const compatible = rows.filter(row => row.type === type && (!row.flowType || row.flowType === point.flowType)
      && (!row.compteurId || !compteurId || row.compteurId === compteurId))
    const seriesContext = {...context, ...current, conflicts}
    const results = periodGroups(measures, compatible).flatMap(group => decisions(group, seriesContext))
    const edits = results.filter(row => ['updated', 'created'].includes(row.action))
    if (apply && edits.length) await publish(tx, edits, compatible, seriesContext)
    reports.push(...results)
  }
  return reports
}
