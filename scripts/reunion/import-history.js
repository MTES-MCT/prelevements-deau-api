#!/usr/bin/env node
import {archiveDisposition, deletionInventory} from '../../lib/declaration-importer/dn-status.js'
import process from 'node:process'
import path from 'node:path'
import {parseArgs} from 'node:util'
import {createHash} from 'node:crypto'
import {createReadStream} from 'node:fs'
import {readFile} from 'node:fs/promises'
import {PutObjectCommand, HeadObjectCommand} from '@aws-sdk/client-s3'
import {loadEnv} from './lib/runtime.js'
import {reservePrivateReport} from './lib/access-cli.js'
import {historyTarget, historyPlanHash, assertHistorySimulation, bindHistoryTargetGlobals, HISTORY_TARGET_OPTIONS, historyTargetArguments} from './lib/history-target.js'
import {HISTORICAL_TRANSFORMER_VERSION} from './lib/history-contract.js'

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
export async function verifyHistoryAssets(operations, root, preparation) {
  const checked = new Map()
  for (const {row, disposition} of operations) {
    if (disposition.startsWith('ARCHIVE_ONLY')) continue
    const assets = [
      ...row.fileLedger.filter(file => file.archivePath).map(file => ({filename: path.join(root, file.archivePath), checksum: file.sha256})),
      ...(row.parsedLedger ?? []).map(file => ({filename: path.join(preparation, file.relativePath), checksum: file.checksum}))
    ]
    for (const {filename, checksum} of assets) {
      if (checked.has(filename)) {
        if (checked.get(filename) !== checksum) throw new Error('Empreintes contradictoires pour une pièce préparée')
        continue
      }
      const hash = createHash('sha256')
      for await (const chunk of createReadStream(filename)) hash.update(chunk)
      if (hash.digest('hex') !== checksum) throw new Error('Fichier préparé modifié avant application')
      checked.set(filename, checksum)
    }
  }
  return checked.size
}

async function uploadVerifiedFile(storage, filename, storageKey, expectedHash, contentType) {
  const bytes = await readFile(filename)
  if (digest(bytes) !== expectedHash) throw new Error('Fichier préparé modifié')
  const s3 = storage.client
  const params = {Bucket: storage.bucket, Key: storageKey}
  let head
  try { head = await s3.send(new HeadObjectCommand(params)) } catch (error) { if (error.$metadata?.httpStatusCode !== 404) throw error }
  if (head) {
    if (head.Metadata?.sha256 !== expectedHash || Number(head.ContentLength) !== bytes.length) throw new Error('Fichier cible différent')
    return 'unchanged'
  }
  await s3.send(new PutObjectCommand({...params, Body: bytes, IfNoneMatch: '*', ContentLength: bytes.length,
    Metadata: {sha256: expectedHash}, ContentType: contentType ?? undefined}))
  return 'created'
}

export async function importHistory({archive, prepared, targetEnv, reportFile, apply = false, sourcePolicy = 'verification', target = 'local', ...targetOptions}) {
  if (!['accepted', 'verification'].includes(sourcePolicy)) throw new Error('Politique de reprise DN inconnue')
  process.umask(0o077)
  const configuration = await loadEnv(targetEnv)
  Object.assign(process.env, configuration, {SENTRY_DSN: '', SENTRY_ENV: '', BREVO_API_KEY: '', SMTP_HOST: '127.0.0.1', SMTP_PORT: '1026'})
  const root = path.resolve(archive), preparation = path.resolve(prepared)
  if (!preparation.startsWith(`${root}/`)) throw new Error('Préparation privée dans archive obligatoire')
  const bytes = await readFile(path.join(preparation, 'manifest.json'))
  if (digest(bytes) !== (await readFile(path.join(preparation, 'manifest.json.sha256'), 'utf8')).trim()) throw new Error('Préparation historique modifiée')
  const manifest = JSON.parse(bytes)
  const dnBytes = await readFile(path.join(root, 'dn/manifest.json'))
  if (digest(dnBytes) !== (await readFile(path.join(root, 'dn/manifest.json.sha256'), 'utf8')).trim()) throw new Error('Inventaire DN modifié')
  const dn = JSON.parse(dnBytes)
  let deleted = dn.deletedDossiers
  if (!deleted) {
    const deletionBytes = await readFile(path.join(root, 'dn/deletions.json'))
    if (digest(deletionBytes) !== (await readFile(path.join(root, 'dn/deletions.json.sha256'), 'utf8')).trim()) throw new Error('Inventaire suppressions modifié')
    deleted = JSON.parse(deletionBytes).deleted
  }
  const deletions = deletionInventory(deleted, dn.pendingDeletedDossiers)
  const sourceHash = historyPlanHash({preparationHash: digest(bytes), deletions: [...deletions.values()], sourcePolicy})
  const context = await historyTarget({target, configuration, sourceHash, targetEnv, apply, ...targetOptions})
  const {prisma, storage, close, attestation, expected, backup} = context
  let output
  let restoreGlobals
  const report = {version: 2, operation: 'history-import', target, apply, sourcePolicy, sourceHash, attestation, backup,
    preparationHash: digest(bytes), startedAt: new Date().toISOString(),
    counters: {created: 0, updated: 0, unchanged: 0, materialized: 0, unassigned: 0, failed: 0, filesCreated: 0, filesUnchanged: 0, partsCreated: 0, partsUnchanged: 0, archiveOnly: 0, nonAcceptedArchived: 0}, dossiers: []}
  try {
    if (apply) restoreGlobals = bindHistoryTargetGlobals(context)
    output = await reservePrivateReport(reportFile)
    const zone = await prisma.zone.findUniqueOrThrow({where: {type_code: {type: 'REGION', code: 'reg-04'}}})
    const declarants = await prisma.declarant.findMany({where: {sourceId: {startsWith: 'reunion:DEP-974:declarant:'}}, select: {userId: true, sourceId: true}})
    const declarantBySource = new Map(declarants.map(item => [item.sourceId, item.userId]))
    const operations = []
    for (const row of manifest.dossiers) {
      const dataBytes = await readFile(path.join(preparation, row.relativePath))
      if (digest(dataBytes) !== row.sha256) throw new Error('Dossier préparé modifié')
      const record = JSON.parse(dataBytes)
      const deletion = deletions.get(row.number)
      const where = {provider_externalId: {provider: record.provider, externalId: record.externalId}}
      if (record.provider !== 'DN' || record.externalId !== `80149:${row.number}` || record.externalId !== row.externalId
        || row.declarantSourceId !== record.payload.declarantSourceId) throw new Error('Dossier hors périmètre DN')
      const existing = await prisma.externalDeclarationRecord.findUnique({where, select: {
        id: true, sourceHash: true, materializationStatus: true, declarationId: true, zoneId: true
      }})
      if (existing?.declarationId) existing.declaration = await prisma.declaration.findUniqueOrThrow({
        where: {id: existing.declarationId}, select: {declarantUserId: true, importSourceId: true, verificationRevision: true, withdrawnAt: true}
      })
      if (existing && existing.zoneId !== zone.id) throw new Error('Dossier externe situé dans une autre zone')
      const archiveOnly = archiveDisposition(record, deletion, sourcePolicy)
      if (archiveOnly && existing) throw new Error('Un dossier réservé à l’archive existe déjà dans la cible')
      record.payload.transformerVersion ??= HISTORICAL_TRANSFORMER_VERSION
      if (deletion) record.payload.sourceDeletion = deletion
      record.sourceHash = digest(JSON.stringify({payload: record.payload, files: record.files}))
      const declarantUserId = declarantBySource.get(record.payload.declarantSourceId)
      if (record.payload.declarantSourceId && !declarantUserId) throw new Error('Préleveur résolu absent de la cible')
      if (existing?.declarationId && (existing.declaration.declarantUserId !== declarantUserId
        || existing.declaration.importSourceId !== `reunion:DN:${record.externalId}` || existing.declaration.withdrawnAt)) {
        throw new Error('Attribution ou retrait PE à vérifier avant la reprise')
      }
      const disposition = archiveOnly ?? (!existing ? 'created' : existing.sourceHash === record.sourceHash ? 'unchanged' : 'updated')
      if (record.payload.reviewedPriorHash && existing?.sourceHash !== record.payload.reviewedPriorHash && disposition !== 'unchanged') {
        throw new Error('Le dossier a changé depuis la revue des arbitrages')
      }
      const completed = existing?.declarationId && existing.materializationStatus === 'COMPLETED'
      const old = completed && disposition !== 'unchanged'
        ? await prisma.externalDeclarationRecord.findUnique({where, select: {payload: true}}) : null
      const metadataOnly = Boolean(old && old.payload.type === record.payload.type
        && historyPlanHash(old.payload.parsedFiles) === historyPlanHash(record.payload.parsedFiles))
      operations.push({row, record, deletion, where, existing, declarantUserId, disposition, metadataOnly})
    }
    report.planHash = historyPlanHash(operations.map(({row, record, existing, declarantUserId, disposition, metadataOnly}) => ({externalId: record.externalId,
      metadataOnly, dossierHash: row.sha256, sourceHash: record.sourceHash, declarantUserId: declarantUserId ?? null, disposition,
      existing: existing ? {id: existing.id, sourceHash: existing.sourceHash, declarationId: existing.declarationId, verificationRevision: existing.declaration?.verificationRevision ?? null, materializationStatus: existing.materializationStatus} : null})))
    if (apply && target === 'testing') assertHistorySimulation(expected, report)
    report.assetsVerified = await verifyHistoryAssets(operations, root, preparation)
    const materializeExternalDeclaration = apply ? (await import('../../lib/services/external-declarations.js')).materializeExternalDeclaration : undefined
    for (const {row, record, deletion, where, existing, declarantUserId, disposition, metadataOnly} of operations) {
      if (disposition.startsWith('ARCHIVE_ONLY')) {
        report.counters[disposition === 'ARCHIVE_ONLY_USER_REQUEST' ? 'archiveOnly' : 'nonAcceptedArchived'] += 1
        report.dossiers.push({externalId: record.externalId, disposition, sourceStatus: record.sourceStatus, sourceDeletion: deletion})
        continue
      }
      report.counters[disposition] += 1
      const result = {externalId: record.externalId, disposition, metadataOnly, declarantResolved: Boolean(declarantUserId), expectedSeries: row.series, expectedValues: row.values}
      try {
        if (apply && disposition === 'unchanged' && (existing.materializationStatus === 'COMPLETED' && existing.declaration?.verificationRevision
          || !declarantUserId)) {
          report.counters[declarantUserId ? 'materialized' : 'unassigned'] += 1
          report.dossiers.push({...result, declarationId: existing.declarationId})
          continue
        }
        if (apply) {
          for (const file of row.fileLedger.filter(item => item.archivePath)) {
            const outcome = await uploadVerifiedFile(storage, path.join(root, file.archivePath), file.storageKey, file.sha256,
              record.files.find(item => item.storageKey === file.storageKey)?.contentType)
            report.counters[outcome === 'created' ? 'filesCreated' : 'filesUnchanged'] += 1
          }
          for (const part of row.parsedLedger ?? []) {
            const outcome = await uploadVerifiedFile(storage, path.join(preparation, part.relativePath), part.storageKey, part.checksum, 'application/json')
            report.counters[outcome === 'created' ? 'partsCreated' : 'partsUnchanged'] += 1
          }
          const stored = disposition === 'unchanged' ? existing : await prisma.externalDeclarationRecord.upsert({
            where: {...where, ...(existing && {sourceHash: existing.sourceHash})},
            create: {...record, zoneId: zone.id, sourceUpdatedAt: record.sourceUpdatedAt ? new Date(record.sourceUpdatedAt) : null},
            update: {...record, ...(declarantUserId && {materializationStatus: 'PROCESSING'}), zoneId: zone.id, sourceUpdatedAt: record.sourceUpdatedAt ? new Date(record.sourceUpdatedAt) : null}})
          if (declarantUserId) {
            const materialized = await materializeExternalDeclaration({recordId: stored.id, declarantUserId, client: prisma,
              metadataOnly, batchId: report.sourceHash,
              storage: {async downloadObject(key) {
                const part = row.parsedLedger.find(item => item.storageKey === key)
                if (!part) throw new Error('Partition non répertoriée')
                return readFile(path.join(preparation, part.relativePath))
              }}})
            Object.assign(result, materialized)
            report.counters.materialized += 1
          } else report.counters.unassigned += 1
        } else if (!declarantUserId) report.counters.unassigned += 1
      } catch (error) {
        report.counters.failed += 1
        result.failed = true
        result.error = {name: error.name, code: error.code ?? error.statusCode ?? null, message: error.message}
      }
      report.dossiers.push(result)
      if (report.dossiers.length % 25 === 0) console.log(JSON.stringify({stage: 'history-import', dossiers: report.dossiers.length, ...report.counters}))
    }
    report.completedAt = new Date().toISOString()
    report.complete = report.counters.failed === 0 && report.dossiers.length === manifest.totalDossiers
    await output.writeFile(`${JSON.stringify(report, null, 2)}\n`)
    console.log(JSON.stringify({stage: 'history-import-complete', complete: report.complete, ...report.counters}))
    return report
  } finally {
    try { restoreGlobals?.(); await output?.close() } finally { await close() }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  const {values} = parseArgs({options: {...HISTORY_TARGET_OPTIONS, archive: {type: 'string'}, prepared: {type: 'string'}, 'target-env': {type: 'string'}, report: {type: 'string'}, apply: {type: 'boolean', default: false}, 'source-policy': {type: 'string', default: 'verification'}}})
  importHistory({archive: values.archive, prepared: values.prepared, targetEnv: values['target-env'], reportFile: values.report, apply: values.apply, sourcePolicy: values['source-policy'], ...historyTargetArguments(values)})
    .then(report => { if (!report.complete) process.exitCode = 2 }).catch(error => {
      console.error(JSON.stringify({stage: 'history-import-failed', error: error.name, code: error.code ?? null}))
      process.exitCode = 1
    })
}
