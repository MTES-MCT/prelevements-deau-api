/* eslint-disable no-await-in-loop -- Priority decisions and cache updates must run in order inside the caller’s transaction. */
import {createHash} from 'node:crypto'
import {nativeDimension} from '../declaration-importer/native-conflicts.js'
import {nativeRecoveryId, nativeRecoveryReference} from '../declaration-importer/native-overlap-recovery.js'
import {normalizeMetricTypeCode} from '../constants/metric-type-codes.js'

const isDn = item => item.source.declaration?.importSourceId?.startsWith('reunion:DN:80149:')
const visible = item => item.instructionStatus !== 'REJECTED'
const isMutable = item => isDn(item) && !item.protectedPublication && !item.instructedAt && !item.instructedByInstructorUserId
  && !item.instructionComment && !item.metadata?.nativeLatestDepositResolution
  && (visible(item) || item.metadata?.dnSelection || item.parsingInfo?.issues?.some(issue => issue.code === 'OVERLAPPING_SERIES'))
const decision = item => item.source.declaration?.verificationStatus === 'VERIFIE'
const deposit = item => +new Date(item.source.declaration?.createdAt ?? 0)
const order = (a, b) => Number(decision(b)) - Number(decision(a)) || deposit(b) - deposit(a)
const range = row => ({periodStart: +new Date(row.periodStart), periodEnd: +new Date(row.periodEnd)})

// A sorted list plus the running maximum of ends handles both individual
// readings and nested periods without comparing every pair of readings.
function overlapIndex(rows) {
  const values = rows.map(range).sort((a, b) => a.periodStart - b.periodStart)
  let max = -Infinity
  for (const value of values) {
    max = Math.max(max, value.periodEnd, value.periodStart + 1)
    value.maxEnd = max
  }
  return row => {
    const {periodStart, periodEnd} = range(row)
    const end = Math.max(periodEnd, periodStart + 1)
    let low = 0, high = values.length
    while (low < high) {
      const mid = Math.floor((low + high) / 2)
      if (values[mid].periodStart < end) low = mid + 1
      else high = mid
    }
    return low > 0 && values[low - 1].maxEnd > periodStart
  }
}

export function selectDnReadings(candidates) {
  const fixed = candidates.filter(c => !isMutable(c) && visible(c))
  const pending = candidates.filter(isMutable).sort((a, b) => order(a, b) || a.id.localeCompare(b.id))
  const retained = fixed.map(c => ({chunk: c, overlaps: overlapIndex(c.values)}))
  const selections = new Map()
  for (const chunk of pending) {
    // At equal priority and deposit time keep the existing choice. With
    // neither side published, leave the ambiguous pair for review.
    const conflicts = retained.filter(x => x.chunk.sourceId !== chunk.sourceId || !isMutable(x.chunk))
    const tied = pending.filter(other => other.sourceId !== chunk.sourceId && order(chunk, other) === 0)
    const ties = tied.filter(other => !visible(chunk) || visible(other) && other.id < chunk.id)
      .map(other => overlapIndex(other.values))
    const selected = chunk.values.filter(value => !conflicts.some(other => other.overlaps(value))
      && !ties.some(overlaps => overlaps(value)))
    selections.set(chunk.id, selected)
    retained.push({chunk, overlaps: overlapIndex(selected)})
  }
  return selections
}

function publicationStatus(chunk) {
  return chunk.metadata?.dnSelection?.originalStatus ?? (visible(chunk) ? chunk.instructionStatus : chunk.exploitationId ? 'VALIDATED' : 'PENDING')
}

// Preserve the complete original on the rejected parent. Publish only whole
// non-conflicting readings via the existing native recovery mechanism.
async function publishSubset(tx, chunk, selected, signature) {
  const id = nativeRecoveryId('dn-selection', chunk.id)
  const {source, values, createdAt, updatedAt, ...fields} = chunk
  const toDay = time => new Date(new Date(time + 4 * 3600000).toISOString().slice(0, 10))
  const metadata = {...chunk.metadata, nativeOverlapRecovery: {
    version: 1, parentChunkId: chunk.id, parentSeriesKey: chunk.seriesKey,
    parentContentHash: chunk.contentHash, selectionHash: signature, valueCount: selected.length
  }}
  delete metadata.dnSelection
  const data = {...fields, id, metadata, seriesKey: `${chunk.seriesKey}:dn-selection`, contentHash: signature,
    parsingInfo: {...chunk.parsingInfo, issues: (chunk.parsingInfo?.issues ?? []).filter(i => i.code !== 'OVERLAPPING_SERIES')},
    instructionStatus: publicationStatus(chunk),
    minDate: toDay(selected.reduce((n, r) => Math.min(n, +r.periodStart), Infinity)),
    maxDate: toDay(selected.reduce((n, r) => Math.max(n, +r.periodEnd - (r.periodStart < r.periodEnd ? 1 : 0)), -Infinity))}
  await tx.chunk.upsert({where: {id}, create: data, update: data})
  await tx.chunkValue.deleteMany({where: {chunkId: id}})
  const ids = selected.map(row => row.id)
  const count = await tx.$executeRaw`
    INSERT INTO "ChunkValue" (id, "chunkId", "metricTypeCode", unit, frequency, "periodStart", "periodEnd", "valueKind", value, remark, metadata, "updatedAt")
    SELECT gen_random_uuid(), ${id}::uuid, "metricTypeCode", unit, frequency, "periodStart", "periodEnd", "valueKind", value, remark,
      metadata || jsonb_build_object('nativeOverlapRecovery', jsonb_build_object('originalValueId', id, 'originalChunkId', "chunkId", 'version', 1)), now()
    FROM "ChunkValue" WHERE "chunkId" = ${chunk.id}::uuid AND id = ANY(${ids}::uuid[])`
  if (count !== selected.length) throw new Error('Sélection de mesures DN incomplète')
}

function key(chunk) {
  return JSON.stringify([chunk.pointPrelevementId, chunk.preleveurUserId, chunk.flowType,
    normalizeMetricTypeCode(chunk.metadata.parameter), chunk.metadata.valueType, nativeDimension(chunk.metadata)])
}

function* connectedPeriods(chunks) {
  let group = [], max = -Infinity
  for (const c of chunks.sort((a, b) => a.minDate - b.minDate)) {
    if (+c.minDate > max) {
      if (group.length) yield group
      group = []
    }
    group.push(c)
    max = Math.max(max, +c.maxDate)
  }
  if (group.length) yield group
}

export async function reconcileDeclarationConflicts(tx, declarationId) {
  const owner = await tx.declaration.findUniqueOrThrow({where: {id: declarationId}, select: {declarantUserId: true, importSourceId: true}})
  if (!owner.importSourceId?.startsWith('reunion:DN:80149:')) return 0
  const points = await tx.$queryRaw`
    SELECT p.id FROM "PointPrelevement" p WHERE p.id IN (
      SELECT c."pointPrelevementId" FROM "Chunk" c JOIN "Source" s ON c."sourceId" = s.id
      WHERE s."declarationId" = ${declarationId}::uuid
    ) ORDER BY p.id FOR UPDATE`
  if (!points.length) return 0
  const chunks = await tx.chunk.findMany({where: {
    preleveurUserId: owner.declarantUserId, pointPrelevementId: {in: points.map(p => p.id)},
    calculationStrategy: 'GENERIC', source: {status: 'COMPLETED', declaration: {withdrawnAt: null}}
  }, include: {source: {select: {declarationId: true, declaration: {select: {createdAt: true, importSourceId: true, verificationStatus: true}}}}}})
  const active = chunks.filter(c => !c.metadata?.superseded && c.metadata?.nativeTemporal && c.metadata.parameter)
  const children = Map.groupBy(active.filter(c => nativeRecoveryReference(c)), c => nativeRecoveryReference(c).parentChunkId)
  const parents = active.filter(c => !nativeRecoveryReference(c))
  // The earlier reviewed-deposit repair records its decision on the
  // published child. Re-evaluating the rejected parent would unpublish
  // the winner and could also expose readings excluded in the same repair.
  for (const parent of parents) {
    const publications = children.get(parent.id) ?? []
    if (!publications.some(child => child.metadata?.nativeLatestDepositResolution)) continue
    parent.protectedPublication = true
    for (const child of publications) child.protectedPublication = true
  }
  const changed = new Set()
  for (const same of Map.groupBy(parents, key).values()) {
    for (const group of connectedPeriods(same)) {
      if (!group.some(c => c.source.declarationId === declarationId)) continue
      if (new Set(group.filter(isDn).map(c => c.sourceId)).size < 2 && !group.some(c => c.metadata.dnSelection)) continue
      const candidates = group.filter(c => isMutable(c) || visible(c))
      // Existing manually arbitrated publications and native deposits are fixed.
      candidates.push(...group.filter(c => !isMutable(c)).flatMap(c => children.get(c.id) ?? []).filter(visible))
      if (!candidates.length) continue
      const ids = candidates.map(c => c.id)
      const rows = await tx.$queryRaw`SELECT id, "chunkId", "periodStart", "periodEnd" FROM "ChunkValue"
        WHERE "chunkId" = ANY(${ids}::uuid[]) ORDER BY "chunkId", "periodStart", id`
      const values = Map.groupBy(rows, r => r.chunkId)
      for (const c of candidates) c.values = values.get(c.id) ?? []
      const selections = selectDnReadings(candidates)
      for (const chunk of candidates.filter(isMutable)) {
        const kept = selections.get(chunk.id)
        const status = kept.length && kept.length === chunk.values.length ? publicationStatus(chunk) : 'REJECTED'
        const partial = kept.length && status === 'REJECTED'
        const hash = createHash('sha256').update(JSON.stringify(kept.map(x => x.id))).digest('hex')
        const prior = (children.get(chunk.id) ?? []).filter(visible)
        if (chunk.instructionStatus === status && (partial ? prior.length === 1 && prior[0].contentHash === hash : !prior.length)) continue
        if (prior.length) await tx.chunk.updateMany({where: {id: {in: prior.map(c => c.id)}}, data: {instructionStatus: 'REJECTED'}})
        if (partial) await publishSubset(tx, chunk, kept, hash)
        const dnSelection = {originalStatus: publicationStatus(chunk), included: kept.length, excluded: chunk.values.length - kept.length, hash}
        await tx.chunk.update({where: {id: chunk.id}, data: {instructionStatus: status, metadata: {...chunk.metadata, dnSelection}}})
        changed.add(chunk.sourceId)
      }
    }
  }
  if (changed.size) {
    const {refreshVolumeMetadataForSourceIds} = await import('./volume-totals.js')
    const {refreshMostRecentAvailableDateForDeclarantPoints} = await import('./declaration-side-effects.js')
    const {computeGlobalPointMatchingStatus} = await import('../handlers/chunks.js')
    await refreshVolumeMetadataForSourceIds([...changed], tx)
    for (const sourceId of changed) {
      const published = await tx.chunk.findMany({where: {sourceId, instructionStatus: {not: 'REJECTED'}}})
      await tx.source.update({where: {id: sourceId}, data: {globalInstructionStatus: computeGlobalPointMatchingStatus(published)}})
    }
    await refreshMostRecentAvailableDateForDeclarantPoints({client: tx, declarantUserId: owner.declarantUserId, pointPrelevementIds: points.map(p => p.id)})
  }
  return changed.size
}
