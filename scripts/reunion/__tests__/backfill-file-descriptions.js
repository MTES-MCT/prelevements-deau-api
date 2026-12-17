import test from 'ava'
import {sha256} from '../lib/core.js'
import {descriptionScope, loadDescriptionPage, planDescriptions, missingDescriptions} from '../backfill-file-descriptions.js'

const sourceId = 'c8878b37-738e-4e84-9d28-9c4aa6dbc853'
const original = Buffer.from('synthetic')
const checksum = sha256(original)
const storageKey = `reunion/80149/123/${checksum}/test.xlsx`
const scope = descriptionScope({target: 'testing', sourceId, limit: 1})
const file = {storageKey, available: true, sourceFileId: 'original', checksum}
const header = {
  sheet: 'Data | T=autre', column: 3, originalParameter: '', originalValueType: '', frequency: '', unit: '',
  detailPointSuivi: '', profondeur: '', dateDebut: '', dateFin: '', commentaire: 'Terrain', hasValues: false
}

function database(files) {
  return {
    declarationFile: {findMany: async () => [1, 2].map(n => ({
      id: 'pe' + n, storageKey, declarationId: 'dossier', declaration: {importSourceId: 'reunion:DN:80149:123'}
    }))},
    externalDeclarationRecord: {findMany: async () => [{declarationId: 'dossier', externalId: '80149:123', sourceHash: 'source', files}]}
  }
}

test('périmètre explicite et borné sur testing uniquement', t => {
  for (const target of ['prod', 'demo', 'local', undefined]) t.throws(() => descriptionScope({target, sourceId}))
  for (const limit of [-1, 0, 101, 2.5]) t.throws(() => descriptionScope({target: 'testing', sourceId, limit}))
  t.throws(() => descriptionScope({target: 'testing'}))
  t.throws(() => descriptionScope({target: 'testing', after: 'invalide'}))
  t.deepEqual(descriptionScope({target: 'testing', after: 'start'}), {after: null, sourceId: null, limit: 50})
})

test('registre DN unique et empreinte de la pièce obligatoires avant lecture du classeur', async t => {
  await t.throwsAsync(loadDescriptionPage(database([file, file]), scope), {message: /ambiguë/})
  await t.throwsAsync(loadDescriptionPage(database([{...file, available: false}]), scope), {message: /manquante/})
  const page = await loadDescriptionPage(database([file]), scope)
  t.is(page.nextCursor, 'pe1')
  t.is(page.files.length, 1)
  await t.throwsAsync(planDescriptions(page, async () => Buffer.from('autre'), () => t.fail()), {message: /Empreinte/})
})

test('simulation et reprise idempotentes, aucun écrasement ou ajout de mesure', async t => {
  const page = await loadDescriptionPage(database([file]), scope)
  const read = async () => original
  const plan = await planDescriptions(page, read, () => [header])
  t.deepEqual(plan.rows, [{fileId: 'pe1', columns: [header]}])
  t.deepEqual(missingDescriptions(plan.rows, []), plan.rows)
  t.deepEqual(missingDescriptions(plan.rows, plan.rows), [])
  const revised = await planDescriptions(page, read, () => [{...header, commentaire: 'Modifié'}])
  t.not(revised.planHash, plan.planHash)
  t.throws(() => missingDescriptions(revised.rows, plan.rows), {message: /refusé/})
})
