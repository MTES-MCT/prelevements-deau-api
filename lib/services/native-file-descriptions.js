import createHttpError from 'http-errors'
import Joi from 'joi'
import {nativeSeriesStats} from './native-series-stats.js'
import {isNativeSource} from './native-source-access.js'

const fields = ['originalParameter', 'originalValueType', 'frequency', 'unit', 'detailPointSuivi',
  'profondeur', 'dateDebut', 'dateFin', 'commentaire']
const columnSchema = Joi.object({
  sheet: Joi.string().max(255).required(),
  column: Joi.number().integer().min(3).max(9).required(),
  ...Object.fromEntries(fields.map(key => [key, Joi.string().allow('').max(32767).required()])),
  hasValues: Joi.boolean().required()
})
const columnsSchema = Joi.array().items(columnSchema).min(1).required()

export function validateNativeColumns(columns) {
  if (columnsSchema.validate(columns, {convert: false}).error
    || new Set(columns.map(item => [item.sheet, item.column].join('|'))).size !== columns.length) {
    throw createHttpError(400, 'Description des colonnes du fichier invalide.')
  }
}

// The declaration is locked by native ingestion. Accept only files in this dossier.
// Offline DN preparations predate PE file IDs and identify the original by storageKey.
export async function saveNativeDescriptions(client, declaration, nativeFiles, historical) {
  if (nativeFiles === undefined) return
  const files = declaration.files ?? []
  if (!Array.isArray(nativeFiles) || nativeFiles.length > files.length) {
    throw createHttpError(400, 'Liste des fichiers natifs invalide.')
  }

  const seen = new Set()
  const rows = nativeFiles.map(description => {
    const file = historical && description?.storageKey
      ? files.find(file => file.storageKey === description.storageKey)
      : files.find(file => file.id === description?.fileId)
    if (!file || seen.has(file.id)) throw createHttpError(400, 'Fichier natif inconnu ou répété dans cette déclaration.')
    seen.add(file.id)
    validateNativeColumns(description.columns)
    return {fileId: file.id, columns: description.columns}
  })
  await Promise.all(rows.map(row => client.nativeFileDescription.upsert({
    where: {fileId: row.fileId}, create: row, update: {columns: row.columns}
  })))
}

function sourceIds(metadata) {
  return [metadata?.fileId, ...(Array.isArray(metadata?.fileIds) ? metadata.fileIds : [])]
    .filter(id => typeof id === 'string' && id.length > 0)
}

function legacyDate(value) {
  // The original parser stored Excel 1900 serials as strings. Re-read headers
  // take precedence and also account for workbooks with a 1904 date system.
  return /^\d{5}(?:\.\d+)?$/.test(value)
    ? new Date(Date.UTC(1899, 11, 30) + Math.trunc(Number(value)) * 86400000).toISOString().slice(0, 10)
    : value
}

function legacyColumn(metadata) {
  if (!metadata?.sheet || !Number.isInteger(metadata.column) || !metadata.originalParameter) return
  const headers = Object.fromEntries(fields.map(key => [key, String(metadata[key] ?? '')]))
  return {sheet: metadata.sheet, column: metadata.column, ...headers,
    dateDebut: legacyDate(headers.dateDebut), dateFin: legacyDate(headers.dateFin), hasValues: true}
}

function addHistoricalReferences(byId, files, ledger) {
  const byKey = new Map(files.map(file => [file.storageKey, file]))
  for (const entry of ledger?.files ?? []) {
    const file = byKey.get(entry.storageKey)
    if (!file || !entry.sourceFileId || entry.available === false) continue
    // Never guess a source from a filename or an ambiguous external reference.
    const id = entry.sourceFileId
    byId.set(id, byId.has(id) && byId.get(id) !== file ? null : file)
  }
}

// Called only after territorial filtering and download permissions. Keep the
// already signed list as the sole authority, including for historical DN IDs.
export async function decorateNativeFiles(client, source, declaration) {
  if (!isNativeSource(source)) return
  const files = declaration.files ?? []
  const chunks = source.chunks ?? []
  const byId = new Map(files.map(file => [file.id, file]))
  const needsLedger = files.length > 0 && chunks.some(chunk => sourceIds(chunk.metadata).some(id => !byId.has(id)))
  const [stats, descriptions, ledger] = await Promise.all([
    nativeSeriesStats(client, chunks, declaration.type),
    files.length ? client.nativeFileDescription.findMany({where: {fileId: {in: [...byId.keys()]}}}) : [],
    needsLedger ? client.externalDeclarationRecord.findUnique({where: {declarationId: declaration.id}, select: {files: true}}) : null
  ])
  addHistoricalReferences(byId, files, ledger)
  const columns = new Map(descriptions.map(row => [row.fileId, row.columns]))
  for (const file of files) file.nativeColumns = columns.get(file.id) ?? []
  for (const chunk of chunks) {
    if (stats.has(chunk.id)) chunk.nativeStats = stats.get(chunk.id)
    const matches = [...new Set(sourceIds(chunk.metadata).map(id => byId.get(id)).filter(Boolean))]
    chunk.sourceFileIds = matches.map(file => file.id)
    if (!matches.length) continue
    const fallback = legacyColumn(chunk.metadata)
    for (const file of matches) {
      if (!columns.has(file.id) && fallback && !file.nativeColumns.some(item => item.sheet === fallback.sheet && item.column === fallback.column)) {
        file.nativeColumns.push(fallback)
      }
    }
    const header = matches.flatMap(file => file.nativeColumns)
      .find(item => item.sheet === chunk.metadata?.sheet && item.column === chunk.metadata?.column) ?? fallback
    if (header) chunk.nativeColumn = header
  }
}
