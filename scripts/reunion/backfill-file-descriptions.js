#!/usr/bin/env node
import {readFile} from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import {pathToFileURL} from 'node:url'
import {parseArgs} from 'node:util'
import {GetObjectCommand} from '@aws-sdk/client-s3'
import {validateNativeColumns} from '../../lib/services/native-file-descriptions.js'
import {reservePrivateReport} from './lib/access-cli.js'
import {sha256} from './lib/core.js'
import {historyTarget, historyPlanHash, assertHistorySimulation, HISTORY_TARGET_OPTIONS, historyTargetArguments} from './lib/history-target.js'
import {loadEnv} from './lib/runtime.js'

const operation = 'reunion-native-file-descriptions-v1'
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i
const maxBytes = 50_000_000
const maxBatchBytes = 500_000_000

export function descriptionScope({target, sourceId, after, limit = 50}) {
  if (target !== 'testing') throw new Error('Reprise limitée à testing.')
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Lot de 1 à 100 fichiers obligatoire.')
  if (!sourceId && !after) throw new Error('Indiquer --source-id ou --after start pour la première page.')
  if ((sourceId && !uuid.test(sourceId)) || (after && after !== 'start' && !uuid.test(after))) {
    throw new Error('Identifiant de source ou curseur invalide.')
  }
  return {sourceId: sourceId || null, after: after === 'start' ? null : after ?? null, limit}
}

// Resolve only completed, non-withdrawn DN dossiers. Never infer an attachment
// from its filename. Both the immutable object key and source hash must match.
export async function loadDescriptionPage(tx, {sourceId, after, limit}) {
  const rows = await tx.declarationFile.findMany({
    where: {
      ...(after && {id: {gt: after}}),
      type: 'data',
      declaration: {withdrawnAt: null, importSourceId: {startsWith: 'reunion:DN:80149:'},
        type: {in: ['reunion_multi_param', 'reunion-multi-param', 'aep-zre', 'icpe-hors-zre']},
        source: {is: {status: 'COMPLETED', ...(sourceId && {id: sourceId})}}}
    },
    select: {id: true, storageKey: true, declarationId: true, declaration: {select: {importSourceId: true}}},
    orderBy: {id: 'asc'}, take: limit + 1
  })
  const page = rows.slice(0, limit)
  const records = await tx.externalDeclarationRecord.findMany({
    where: {provider: 'DN', materializationStatus: 'COMPLETED', declarationId: {in: page.map(row => row.declarationId)}},
    select: {declarationId: true, externalId: true, sourceHash: true, files: true}
  })
  const files = page.map(row => {
    const record = records.find(item => item.declarationId === row.declarationId)
    if (!record || row.declaration.importSourceId !== `reunion:DN:${record.externalId}`) throw new Error('Dossier DN non confirmé.')
    const entries = record.files.filter(item => item.storageKey === row.storageKey)
    const [file] = entries
    if (entries.length !== 1 || !file.available || !file.sourceFileId || !/^[a-f0-9]{64}$/.test(file.checksum)
      || !row.storageKey.startsWith(`reunion/${record.externalId.replace(':', '/')}/${file.checksum}/`)) {
      throw new Error('Pièce DN manquante ou ambiguë.')
    }
    return {fileId: row.id, declarationId: row.declarationId, key: row.storageKey, sourceHash: record.sourceHash, checksum: file.checksum}
  })
  return {files, nextCursor: rows.length > limit ? page.at(-1).id : null}
}

async function readOriginal(storage, key) {
  const object = await storage.client.send(new GetObjectCommand({
    Bucket: storage.bucket, Key: key, Range: `bytes=0-${maxBytes}`
  }), {abortSignal: AbortSignal.timeout(60000)})
  if (!object.ContentLength || object.ContentLength > maxBytes) {
    object.Body?.destroy()
    throw new Error('Taille de la pièce hors limites.')
  }
  return Buffer.from(await object.Body.transformToByteArray())
}

export async function planDescriptions(page, read, parse) {
  const rows = []
  let bytes = 0
  for (const file of page.files) {
    // One workbook in memory at a time, outside PostgreSQL transactions.
    const buffer = await read(file.key)
    bytes += buffer.length
    if (buffer.length > maxBytes || bytes > maxBatchBytes) throw new Error('Lot trop volumineux, réduire --limit.')
    if (sha256(buffer) !== file.checksum) throw new Error('Empreinte de la pièce différente du registre DN.')
    const columns = parse(buffer)
    if (!columns.length) continue
    validateNativeColumns(columns)
    rows.push({fileId: file.fileId, columns})
  }
  return {rows, planHash: historyPlanHash({page, rows})}
}

export function missingDescriptions(rows, current) {
  const existing = new Map(current.map(row => [row.fileId, row.columns]))
  return rows.filter(row => {
    if (!existing.has(row.fileId)) return true
    if (historyPlanHash(existing.get(row.fileId)) !== historyPlanHash(row.columns)) {
      throw new Error('En-têtes existants différents, écrasement refusé.')
    }
    return false
  })
}

async function inspect(tx, scope, page, rows, apply) {
  if (!apply) await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY')
  await tx.$executeRawUnsafe("SET LOCAL lock_timeout = '3s'")
  if (historyPlanHash(await loadDescriptionPage(tx, scope)) !== historyPlanHash(page)) throw new Error('Dossiers modifiés depuis la lecture.')
  const [table] = await tx.$queryRaw`SELECT to_regclass('"NativeFileDescription"') IS NOT NULL AS ready`
  if (!table.ready && apply) throw new Error('Appliquer la migration des en-têtes avant la reprise.')
  const read = () => tx.nativeFileDescription.findMany({where: {fileId: {in: rows.map(row => row.fileId)}}})
  const changes = missingDescriptions(rows, table.ready ? await read() : [])
  if (apply && changes.length) {
    await tx.nativeFileDescription.createMany({data: changes})
    if (missingDescriptions(rows, await read()).length) throw new Error('Reprise incomplète.')
  }
  return {changes: changes.length, existing: rows.length - changes.length}
}

export async function backfillDescriptions({target, targetEnv, parserModule, reportFile, sourceId, after, limit,
  apply = false, ...targetOptions}) {
  const scope = descriptionScope({target, sourceId, after, limit})
  const parser = path.resolve(parserModule)
  const sourceHash = historyPlanHash({operation, scope, parser: sha256(await readFile(parser))})
  const {readHistoricalReunionColumns} = await import(pathToFileURL(parser).href)
  if (typeof readHistoricalReunionColumns !== 'function') throw new Error('Module du parseur incompatible.')
  const configuration = await loadEnv(targetEnv)
  const {prisma, close, storage, attestation, expected} = await historyTarget({
    ...targetOptions, target, configuration, sourceHash, targetEnv, apply, withStorage: true
  })
  let output
  try {
    output = await reservePrivateReport(reportFile)
    const page = await prisma.$transaction(async tx => {
      await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY')
      return loadDescriptionPage(tx, scope)
    }, {isolationLevel: 'RepeatableRead', timeout: 30000})
    if (!page.files.length) throw new Error('Aucun classeur DN dans ce périmètre.')
    const {rows, planHash} = await planDescriptions(page, key => readOriginal(storage, key), readHistoricalReunionColumns)
    const report = {target, operation, apply, scope, sourceHash, planHash,
      attestation: {fingerprint: attestation.fingerprint, confirmation: attestation.confirmation},
      files: page.files.length, nextCursor: page.nextCursor, filesWithoutHeaders: page.files.length - rows.length,
      columns: rows.reduce((sum, row) => sum + row.columns.length, 0),
      notesWithoutValues: rows.reduce((sum, row) => sum + row.columns.filter(c => !c.hasValues && c.commentaire).length, 0)}
    if (apply) assertHistorySimulation(expected, report)
    const summary = await prisma.$transaction(tx => inspect(tx, scope, page, rows, apply),
      {isolationLevel: 'Serializable', timeout: 60000})
    const result = {...report, ...summary, complete: true}
    await output.writeFile(`${JSON.stringify(result, null, 2)}\n`)
    return result
  } finally {
    await output?.close()
    await close()
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  const {values} = parseArgs({options: {...HISTORY_TARGET_OPTIONS, 'target-env': {type: 'string'},
    'parser-module': {type: 'string'}, report: {type: 'string'}, 'source-id': {type: 'string'},
    after: {type: 'string'}, limit: {type: 'string', default: '50'}, apply: {type: 'boolean', default: false}}})
  backfillDescriptions({...historyTargetArguments(values), targetEnv: values['target-env'], parserModule: values['parser-module'],
    reportFile: values.report, sourceId: values['source-id'], after: values.after, limit: Number(values.limit), apply: values.apply})
    .then(({files, changes, existing, notesWithoutValues, nextCursor, apply}) => {
      console.log(JSON.stringify({operation, apply, files, changes, existing, notesWithoutValues, nextCursor}))
    })
    .catch(error => {
      console.error(JSON.stringify({operation, error: error.name, code: error.code ?? null}))
      process.exitCode = 1
    })
}
