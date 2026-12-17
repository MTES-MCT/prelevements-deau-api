import test from 'ava'
import {decorateNativeFiles, saveNativeDescriptions} from '../native-file-descriptions.js'
import {scopeNativeSource} from '../native-source-access.js'

const header = {
  sheet: 'Data | T=autre', column: 3, originalParameter: 'température', originalValueType: 'valeur brute',
  frequency: '1 jour', unit: '°C', detailPointSuivi: 'Sonde A', profondeur: '3', dateDebut: '2026-09-01',
  dateFin: '', commentaire: 'Terrain', hasValues: true
}
const files = [
  {id: 'pe1', storageKey: 'key1', filename: 'suivi.xlsx'},
  {id: 'pe2', storageKey: 'key2', filename: 'suivi.xlsx'}
]
const getFiles = () => ({id: 'dossier', files: structuredClone(files)})
const getChunk = (fileId, extra = {}) => ({metadata: {fileId, sourceFile: 'suivi.xlsx', sheet: header.sheet, column: 3, ...extra}})
const getSource = chunks => ({metadata: {nativeTemporal: true}, chunks})

test('les références PE et DN utilisent uniquement les pièces du dossier, même si les noms se répètent', async t => {
  const declaration = getFiles()
  const note = {...header, column: 4, commentaire: 'Sans mesure', hasValues: false}
  const source = getSource([
    getChunk('dn2'), getChunk('pe1', {fileIds: ['dn2', 'pe1']}), getChunk('foreign'), getChunk('ambiguous'), getChunk('dn2')
  ])
  const client = {
    nativeFileDescription: {findMany: async ({where}) => {
      t.deepEqual(where.fileId.in, ['pe1', 'pe2'])
      return [{fileId: 'pe2', columns: [header, note]}]
    }},
    externalDeclarationRecord: {findUnique: async ({where}) => {
      t.is(where.declarationId, 'dossier')
      return {files: [{sourceFileId: 'dn2', storageKey: 'key2'}, {sourceFileId: 'foreign', storageKey: 'other'},
        {sourceFileId: 'ambiguous', storageKey: 'key1'}, {sourceFileId: 'ambiguous', storageKey: 'key2'}]}
    }}
  }
  await decorateNativeFiles(client, source, declaration)
  t.deepEqual(source.chunks.map(c => c.sourceFileIds), [['pe2'], ['pe1', 'pe2'], [], [], ['pe2']])
  t.deepEqual(declaration.files[1].nativeColumns, [header, note])
  t.deepEqual(source.chunks[0].nativeColumn, header)
  t.is(source.chunks.length, 5)
})

test('accès partiel ou sans téléchargement, aucune consultation du registre ou des en-têtes', async t => {
  const source = scopeNativeSource({...getSource([getChunk('dn2', header)]), declaration: getFiles(), _count: {chunks: 2}})
  await decorateNativeFiles({}, source, source.declaration)
  t.deepEqual(source.chunks[0].sourceFileIds, [])
  t.deepEqual(source.declaration.files, [])
  t.falsy(source.chunks[0].nativeColumn)
})

test('les séries historiques découpées gardent un seul en-tête et une date lisible avant reprise', async t => {
  const declaration = getFiles()
  const chunk = getChunk('pe1', {...header, dateDebut: '46266', dateFin: 'Texte libre'})
  const source = getSource([chunk, structuredClone(chunk)])
  await decorateNativeFiles({nativeFileDescription: {findMany: async () => []}}, source, declaration)
  t.is(declaration.files[0].nativeColumns.length, 1)
  t.is(source.chunks[0].nativeColumn.dateDebut, '2026-09-01')
  t.is(source.chunks[1].nativeColumn.dateFin, 'Texte libre')
})

test('ingestion des en-têtes réservée aux pièces du dossier, clé S3 uniquement lors de la reprise DN', async t => {
  const declaration = getFiles()
  const storage = {storageKey: 'key1', columns: [header]}
  const current = {fileId: 'pe1', columns: [header]}
  for (const invalid of [[storage], [{...current, fileId: 'pe3'}], [current, current],
    [{...current, columns: [header, header]}], [{...current, columns: undefined}],
    [{...current, columns: [{...header, storageKey: 'forbidden'}]}]]) {
    // eslint-disable-next-line no-await-in-loop
    t.is((await t.throwsAsync(saveNativeDescriptions({}, declaration, invalid, false))).status, 400)
  }
  const client = {nativeFileDescription: {upsert: async ({create}) => t.deepEqual(create, current)}}
  await saveNativeDescriptions(client, declaration, [storage], true)
  await saveNativeDescriptions(client, declaration, [current], false)
})

test('les statistiques de suivi détaillé ne portent que sur les séries visibles hors volume, en une requête', async t => {
  const source = getSource([
    {id: 'index', metadata: {nativeTemporal: true, parameter: 'index'}},
    {id: 'temp', metadata: {nativeTemporal: true, parameter: 'température'}},
    {id: 'volume', metadata: {nativeTemporal: true, parameter: 'volume prélevé'}},
    {id: 'legacy', metadata: {parameter: 'index'}}
  ])
  const stats = {first: 0, last: 10, min: 0, max: 10, avg: 5}
  let calls = 0
  const client = {$queryRaw: async query => {
    calls++
    t.deepEqual(query.values.filter(value => typeof value === 'string'), ['index', 'temp'])
    return [{id: 'index', ...stats}]
  }}
  await decorateNativeFiles(client, source, {type: 'reunion_camion_citerne'})
  t.is(calls, 0)
  await decorateNativeFiles(client, source, {type: 'reunion-multi-param'})
  t.is(calls, 1)
  t.deepEqual(source.chunks.map(c => c.nativeStats), [stats, undefined, undefined, undefined])
})
