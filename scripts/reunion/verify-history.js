#!/usr/bin/env node
import {archiveDisposition, deletionInventory} from '../../lib/declaration-importer/dn-status.js'
import {nativeDimension, periodsOverlap} from '../../lib/declaration-importer/native-conflicts.js'
import {nativeRecoveryReference} from '../../lib/declaration-importer/native-overlap-recovery.js'
import process from 'node:process'
import path from 'node:path'
import {parseArgs} from 'node:util'
import {createHash} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {GetObjectCommand} from '@aws-sdk/client-s3'
import {loadEnv} from './lib/runtime.js'
import {reservePrivateReport} from './lib/access-cli.js'
import {historyTarget, historyPlanHash, bindHistoryTargetGlobals, HISTORY_TARGET_OPTIONS, historyTargetArguments} from './lib/history-target.js'
import {HISTORICAL_TRANSFORMER_VERSION} from './lib/history-contract.js'

const digest = value => createHash('sha256').update(value).digest('hex')
const scaled = value => {
  const text = String(value), negative = text.startsWith('-'), [whole, fraction = ''] = text.replace(/^[+-]/, '').split('.')
  return (negative ? -1n : 1n) * BigInt(`${whole}${fraction.padEnd(30, '0')}`)
}
const canonical = value => {
  if (value instanceof Date) return value.toISOString()
  if (value && typeof value.toFixed === 'function') return value.toFixed()
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
  return value
}
async function verifiedBytes(filename, checksum) {
  const bytes = await readFile(filename)
  if (digest(bytes) !== checksum) throw new Error('Empreinte archive différente')
  return bytes
}
async function verifyObject(storage, storageKey, checksum) {
  const response = await storage.client.send(new GetObjectCommand({Bucket: storage.bucket, Key: storageKey}))
  const hash = createHash('sha256')
  for await (const bytes of response.Body) hash.update(bytes)
  if (hash.digest('hex') !== checksum) throw new Error('Contenu S3 différent de l’archive')
}
const latestDepositPolicy = 'REUNION_DN_LATEST_DEPOSIT'
const measure = ({periodStart, periodEnd, value, metricTypeCode, unit, frequency, valueKind}) =>
  ({periodStart, periodEnd, value, metricTypeCode, unit, frequency, valueKind})
const reading = row => ({...measure(row), remark: row.remark, metadata: row.metadata})
const matches = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b))

function provenReplacement(chunk, externalId, audit, values) {
  const {reviewHash, originalValue, decision, originalChunk, winnerDateEvidence, loserDateEvidence} = audit.metadata ?? {}
  const publication = values.get(audit.replacementChunkValueId)
  const winner = values.get(decision?.winnerValueId)
  const child = publication?.chunk, parent = winner?.chunk
  const recovery = nativeRecoveryReference(child)
  if (!decision || !publication || !winner || !recovery || !originalChunk || !originalValue
    || !/^[a-f0-9]{64}$/.test(reviewHash) || audit.conflictPolicy !== latestDepositPolicy
    || chunk.metadata.nativeLatestDepositResolution.reviewHash !== reviewHash
    || child.metadata.nativeLatestDepositResolution?.reviewHash !== reviewHash
    || child.metadata.nativeLatestDepositResolution.decisionField !== 'dateDepot') return false
  const declaration = child.source.declaration
  if (audit.replacedChunkId !== chunk.id || audit.replacedSourceId !== chunk.sourceId
    || originalValue.id !== audit.replacedChunkValueId || originalValue.chunkId !== chunk.id || values.has(originalValue.id)
    || originalChunk.id !== chunk.id || originalChunk.seriesKey !== chunk.seriesKey || originalChunk.contentHash !== chunk.contentHash
    || !matches(measure(originalValue), measure(audit)) || decision.loserValueId !== originalValue.id
    || externalId !== `80149:${decision.loserDossier}` || decision.publicationValueId !== publication.id
    || declaration?.importSourceId !== `reunion:DN:80149:${decision.winnerDossier}` || declaration.withdrawnAt !== null
    || child.source.status !== 'COMPLETED' || !['VALIDATED', 'PENDING', 'AUTOMATICALLY_VALIDATED'].includes(child.instructionStatus)
    || child.metadata.superseded || parent.metadata.superseded || parent.instructionStatus !== 'REJECTED'
    || decision.winnerDateDepot !== winnerDateEvidence?.dateDepot || decision.loserDateDepot !== loserDateEvidence?.dateDepot
    || !(new Date(decision.winnerDateDepot) > new Date(decision.loserDateDepot))) return false

  const {nativeOverlapRecovery: origin, ...metadata} = publication.metadata
  return audit.replacementChunkId === child.id && audit.replacementSourceId === child.sourceId
    && parent.sourceId === child.sourceId && recovery.parentChunkId === parent.id
    && recovery.parentSeriesKey === parent.seriesKey && recovery.parentContentHash === parent.contentHash
    && origin?.originalValueId === winner.id && origin.originalChunkId === parent.id
    && matches({...reading(publication), metadata}, reading(winner))
    && decision.pointId === chunk.pointPrelevementId && audit.pointPrelevementId === chunk.pointPrelevementId
    && [parent, child].every(c => c.pointPrelevementId === chunk.pointPrelevementId && c.preleveurUserId === chunk.preleveurUserId
      && c.flowType === chunk.flowType && c.metadata.valueType === chunk.metadata.valueType && nativeDimension(c.metadata) === nativeDimension(chunk.metadata))
    && publication.metricTypeCode === audit.metricTypeCode && publication.unit === audit.unit && publication.frequency === audit.frequency
    && periodsOverlap(publication, audit)
}

// For an arbitrated series, verify every remaining reading and the exact missing
// originals, never just a difference in counts. A winner may only partially overlap.
export async function verifyReviewedSeries(prisma, chunk, expected, externalId, audits) {
  const ids = chunk.metadata?.nativeLatestDepositResolution?.replacedValueIds
  const live = await prisma.chunkValue.findMany({where: {chunkId: chunk.id}})
  const failure = {ok: false, actual: live.length, expected: expected.length, reason: 'UNPROVEN_REPLACEMENT'}
  if (!Array.isArray(ids) || !ids.length || ids.length !== audits.length || new Set(ids).size !== ids.length
    || !matches([...ids].sort(), audits.map(a => a.replacedChunkValueId).sort())) return failure
  const related = await prisma.chunkValue.findMany({
    where: {id: {in: audits.flatMap(a => [a.replacedChunkValueId, a.replacementChunkValueId, a.metadata?.decision?.winnerValueId]).filter(Boolean)}},
    include: {chunk: {include: {source: {select: {status: true, declaration: {select: {importSourceId: true, withdrawnAt: true}}}}}}}
  })
  const values = new Map(related.map(v => [v.id, v]))
  if (!audits.every(a => provenReplacement(chunk, externalId, a, values))) return failure
  const remaining = new Set(expected.map(row => JSON.stringify(canonical(reading(row)))))
  if (remaining.size !== expected.length) return failure
  for (const row of [...live, ...audits.map(a => a.metadata.originalValue)]) {
    if (!remaining.delete(JSON.stringify(canonical(reading(row))))) return failure
  }
  if (remaining.size) return failure
  return {ok: true, actual: live.length, samples: live.length, reviewedReplacements: ids.length}
}

async function verifySeries(prisma, chunk, expected) {
  if (!chunk) return {ok: expected.length === 0, reason: 'MISSING_CHUNK'}
  const stats = await prisma.chunkValue.aggregate({where: {chunkId: chunk.id}, _count: {_all: true}, _sum: {value: true},
    _min: {periodStart: true}, _max: {periodEnd: true}})
  if (!expected.length) return {ok: stats._count._all === 0, actual: stats._count._all}
  const expectedSum = expected.reduce((sum, value) => sum + scaled(value.value), 0n)
  const maxEnd = expected.reduce((max, value) => value.periodEnd > max ? value.periodEnd : max, expected[0].periodEnd)
  const positions = [...new Set([0, Math.floor(expected.length / 4), Math.floor(expected.length / 2), Math.floor(expected.length * 3 / 4), expected.length - 1])]
  const samples = positions.map(index => expected[index])
  const actualSamples = await prisma.chunkValue.findMany({where: {chunkId: chunk.id,
    OR: samples.map(value => ({periodStart: value.periodStart, periodEnd: value.periodEnd}))},
  select: {periodStart: true, periodEnd: true, value: true, metricTypeCode: true, unit: true, frequency: true, valueKind: true, remark: true, metadata: true}})
  const actualByPeriod = new Map(actualSamples.map(value => [`${value.periodStart.toISOString()}/${value.periodEnd.toISOString()}`, value]))
  const samplesMatch = samples.every(value => JSON.stringify(canonical(value)) === JSON.stringify(canonical(actualByPeriod.get(`${value.periodStart.toISOString()}/${value.periodEnd.toISOString()}`))))
  const ok = stats._count._all === expected.length && scaled(stats._sum.value?.toFixed() ?? '0') === expectedSum
    && +stats._min.periodStart === +expected[0].periodStart && +stats._max.periodEnd === +maxEnd && samplesMatch
  return {ok, actual: stats._count._all, expected: expected.length, samples: samples.length, samplesMatch}
}

export async function verifyHistory({archive, prepared, targetEnv, reportFile, sourcePolicy = 'verification', target = 'local', ...targetOptions}) {
  if (!['accepted', 'verification'].includes(sourcePolicy)) throw new Error('Politique de reprise DN inconnue')
  process.umask(0o077)
  const configuration = await loadEnv(targetEnv)
  Object.assign(process.env, configuration, {SENTRY_DSN: ''})
  const root = path.resolve(archive), preparation = path.resolve(prepared)
  if (!preparation.startsWith(`${root}/`)) throw new Error('Préparation privée dans archive obligatoire')
  const manifestBytes = await verifiedBytes(path.join(preparation, 'manifest.json'), (await readFile(path.join(preparation, 'manifest.json.sha256'), 'utf8')).trim())
  const manifest = JSON.parse(manifestBytes)
  const dn = JSON.parse(await verifiedBytes(path.join(root, 'dn/manifest.json'), (await readFile(path.join(root, 'dn/manifest.json.sha256'), 'utf8')).trim()))
  const deleted = dn.deletedDossiers ?? JSON.parse(await verifiedBytes(path.join(root, 'dn/deletions.json'), (await readFile(path.join(root, 'dn/deletions.json.sha256'), 'utf8')).trim())).deleted
  const deletions = deletionInventory(deleted, dn.pendingDeletedDossiers)
  const sourceHash = historyPlanHash({preparationHash: digest(manifestBytes), deletions: [...deletions.values()], sourcePolicy})
  const context = await historyTarget({target, configuration, sourceHash, targetEnv, ...targetOptions})
  const {prisma, storage, close, attestation} = context
  let output
  let restoreGlobals
  const report = {version: 2, operation: 'history-verify', target, attestation, sourceHash, sourcePolicy, preparationHash: digest(manifestBytes), startedAt: new Date().toISOString(),
    counters: {materialized: 0, unassigned: 0, archiveOnly: 0, nonAcceptedArchived: 0, objectsVerified: 0, series: 0, values: 0, rejectedRows: 0, sampledValues: 0, reviewedReplacements: 0}, valuesByStatus: {}, seriesByStatus: {}, dossiers: [], failures: []}
  const objectsVerified = new Set()
  try {
    restoreGlobals = bindHistoryTargetGlobals(context)
    output = await reservePrivateReport(reportFile)
    const {normalizeNativeValues} = await import('../../lib/declaration-importer/native.js')
    const replacements = Map.groupBy(await prisma.chunkValueReplacement.findMany({where: {conflictPolicy: latestDepositPolicy}}), r => r.replacedChunkId)
    for (const row of manifest.dossiers) {
      const input = JSON.parse(await verifiedBytes(path.join(preparation, row.relativePath), row.sha256))
      const record = await prisma.externalDeclarationRecord.findUnique({where: {provider_externalId: {provider: 'DN', externalId: row.externalId}}})
      const result = {externalId: row.externalId}
      const archiveOnly = archiveDisposition(input, deletions.get(row.number), sourcePolicy)
      if (archiveOnly === 'ARCHIVE_ONLY_USER_REQUEST') {
        report.counters.archiveOnly += 1
        if (record) report.failures.push({externalId: row.externalId, code: 'ARCHIVE_ONLY_RECORD_VISIBLE'})
        report.dossiers.push({...result, disposition: 'ARCHIVE_ONLY'})
        continue
      }
      if (archiveOnly) {
        report.counters.nonAcceptedArchived += 1
        if (record) report.failures.push({externalId: row.externalId, code: 'NON_ACCEPTED_RECORD_VISIBLE'})
        report.dossiers.push({...result, disposition: 'ARCHIVE_ONLY_NON_ACCEPTED'})
        continue
      }
      if (!record) { report.failures.push({externalId: row.externalId, code: 'MISSING_RECORD'}); continue }
      input.payload.transformerVersion ??= HISTORICAL_TRANSFORMER_VERSION
      if (deletions.has(row.number)) input.payload.sourceDeletion = deletions.get(row.number)
      if (record.sourceHash !== digest(JSON.stringify({payload: input.payload, files: input.files})) || record.sourceStatus !== input.sourceStatus) {
        report.failures.push({externalId: row.externalId, code: 'SOURCE_RECORD_DIFFER'})
      }
      if (!row.declarantSourceId && record.declarationId) report.failures.push({externalId: row.externalId, code: 'UNASSIGNED_RECORD_MATERIALIZED'})
      if (record.declarationId && row.declarantSourceId) {
        const declaration = await prisma.declaration.findUnique({where: {id: record.declarationId}, select: {declarant: {select: {sourceId: true}}, type: true}})
        if (declaration?.declarant.sourceId !== row.declarantSourceId || declaration.type !== input.payload.type) report.failures.push({externalId: row.externalId, code: 'DECLARATION_ASSOCIATION_DIFFER'})
      }
      const source = record.declarationId ? await prisma.source.findUnique({where: {declarationId: record.declarationId}, include: {chunks: true}}) : null
      if (record.declarationId && (source?.status !== 'COMPLETED' || record.materializationStatus !== 'COMPLETED')) report.failures.push({externalId: row.externalId, code: 'INCOMPLETE_MATERIALIZATION'})
      if (!record.declarationId && row.declarantSourceId) report.failures.push({externalId: row.externalId, code: 'RESOLVED_DECLARANT_NOT_MATERIALIZED'})
      report.counters[record.declarationId ? 'materialized' : 'unassigned'] += 1
      const chunks = new Map((source?.chunks ?? []).map(chunk => [chunk.seriesKey, chunk]))
      for (const file of input.files.filter(file => file.available)) {
        if (!objectsVerified.has(file.storageKey)) { await verifyObject(storage, file.storageKey, file.checksum); objectsVerified.add(file.storageKey) }
      }
      let actualValues = 0, expectedValues = 0
      for (const part of row.parsedLedger ?? []) {
        if (!objectsVerified.has(part.storageKey)) { await verifyObject(storage, part.storageKey, part.checksum); objectsVerified.add(part.storageKey) }
        const parsed = JSON.parse(await verifiedBytes(path.join(preparation, part.relativePath), part.checksum))
        for (const series of parsed.data.series) {
          const normalized = normalizeNativeValues(series)
          expectedValues += normalized.values.length
          report.counters.rejectedRows += series.data.length - normalized.values.length
          if (!source) continue
          const chunk = chunks.get(series.seriesKey)
          if (chunk && normalized.values.length) {
            const expectedMetadata = {...series.metadata, nativeTemporal: true, parameter: normalized.values[0].metricTypeCode,
              unit: series.unit, frequency: series.frequency, valueType: series.valueType, sourcePointReference: series.pointPrelevement}
            const different = Object.keys(expectedMetadata).filter(key => JSON.stringify(canonical(expectedMetadata[key])) !== JSON.stringify(canonical(chunk.metadata?.[key])))
            if (different.length) report.failures.push({externalId: row.externalId, seriesKey: series.seriesKey, code: 'SERIES_METADATA_DIFFER', fields: different})
          }
          const audits = replacements.get(chunk?.id) ?? []
          const validation = audits.length || chunk?.metadata?.nativeLatestDepositResolution?.replacedValueIds
            ? await verifyReviewedSeries(prisma, chunk, normalized.values, row.externalId, audits)
            : await verifySeries(prisma, chunk, normalized.values)
          report.counters.reviewedReplacements += validation.reviewedReplacements ?? 0
          report.counters.series += 1; report.counters.sampledValues += validation.samples ?? 0
          actualValues += validation.actual ?? 0
          const status = chunks.get(series.seriesKey)?.instructionStatus ?? 'EMPTY'
          report.seriesByStatus[status] = (report.seriesByStatus[status] ?? 0) + 1
          report.valuesByStatus[status] = (report.valuesByStatus[status] ?? 0) + (validation.actual ?? 0)
          if (!validation.ok) report.failures.push({externalId: row.externalId, seriesKey: series.seriesKey, code: 'VALUES_DIFFER', ...validation})
        }
      }
      report.counters.values += actualValues
      report.dossiers.push({...result, disposition: source ? 'MATERIALIZED' : 'UNASSIGNED', expectedValues, actualValues})
      if (report.dossiers.length % 25 === 0) console.log(JSON.stringify({stage: 'history-verify', dossiers: report.dossiers.length, failures: report.failures.length, values: report.counters.values}))
    }
    report.counters.objectsVerified = objectsVerified.size
    report.completedAt = new Date().toISOString(); report.ok = report.failures.length === 0
    await output.writeFile(`${JSON.stringify(report, null, 2)}\n`)
    console.log(JSON.stringify({stage: 'history-verified', ok: report.ok, failures: report.failures.length, ...report.counters}))
    return report
  } finally { try { restoreGlobals?.(); await output?.close() } finally { await close() } }
}
if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  const {values} = parseArgs({options: {...HISTORY_TARGET_OPTIONS, archive: {type: 'string'}, prepared: {type: 'string'}, 'target-env': {type: 'string'}, report: {type: 'string'}, 'source-policy': {type: 'string', default: 'verification'}}})
  verifyHistory({archive: values.archive, prepared: values.prepared, targetEnv: values['target-env'], reportFile: values.report, sourcePolicy: values['source-policy'], ...historyTargetArguments(values)})
    .then(report => { if (!report.ok) process.exitCode = 2 }).catch(error => { console.error(JSON.stringify({stage: 'history-verify-failed', error: error.name, code: error.code ?? null, message: error.message})); process.exitCode = 1 })
}
