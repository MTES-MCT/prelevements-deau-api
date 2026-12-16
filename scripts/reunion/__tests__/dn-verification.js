import test from 'ava'
import {archiveDisposition, deletionInventory, dnDeclarationComment, dnDecision} from '../../../lib/declaration-importer/dn-status.js'
import {selectDnReadings} from '../../../lib/services/declaration-conflicts.js'

const date = '2026-07-12T19:31:08+04:00'
function record(state, overrides = {}) {
  return {externalId: '80149:1', sourceStatus: state, payload: {rawDossier: {number: 1, state,
    dateTraitement: date, datePassageEnInstruction: date, datePassageEnConstruction: date, ...overrides}}}
}
test('le numéro DN complète le commentaire sans le remplacer ni le dupliquer au rejeu', t => {
  const externalId = '80149:12345'
  const reference = 'Dossier DN n°12345'
  for (const empty of [null, undefined, ' ', 'Dossier historique DN 80149:12345']) {
    t.is(dnDeclarationComment(externalId, empty), reference)
  }
  const original = 'Arrêt de la pompe\nCompteur 123456'
  const expected = `${original}\n${reference}`
  t.is(dnDeclarationComment(externalId, original), expected)
  t.is(dnDeclarationComment(externalId, original + '\n'), expected)
  t.is(dnDeclarationComment(externalId, expected), expected)
  t.is(dnDeclarationComment(externalId, 'Voir le dossier 12345.'), 'Voir le dossier 12345.')
})

test('DN verification maps documented decisions and preserves original dates', t => {
  const traitements = [{state: 'refuse', dateTraitement: date, emailAgentTraitant: 'wrong@example.test'},
    {state: 'accepte', dateTraitement: '2026-07-12T15:31:08Z', emailAgentTraitant: 'reviewer@example.test'}]
  t.deepEqual(dnDecision(record('accepte', {traitements})), {status: 'VERIFIE', author: 'reviewer@example.test', occurredAt: date})
  t.is(dnDecision(record('en_instruction')).status, 'NON_VERIFIE')
  t.is(dnDecision(record('en-construction')).status, 'A_CLARIFIER')
  t.is(dnDecision(record('accepte')).author, null)
  t.is(archiveDisposition(record('en_instruction'), null, 'accepted'), 'ARCHIVE_ONLY_NON_ACCEPTED')
  t.throws(() => dnDecision(record('accepte', {number: 2})))
})
test('DN excludes withdrawals and archives, including pending deletions, while retaining documented expirations', t => {
  const expired = {number: 1, reason: 'expired', state: 'accepte'}
  for (const state of ['refuse', 'sans_suite', 'archive', 'inconnu']) t.is(dnDecision(record(state)), null)
  t.is(dnDecision(record('accepte', {archived: true}), expired), null)
  t.is(dnDecision(record('accepte'), {reason: 'user_request'}), null)
  t.is(dnDecision(record('accepte'), expired).status, 'VERIFIE')
  t.is(dnDecision(record('en_instruction'), expired), null)
  t.is(dnDecision(record('en_construction'), deletionInventory([], [{number: 1}]).get(1)), null)
})
function series(id, status, day, values, native = false) {
  return {id, sourceId: id, source: {declaration: {importSourceId: native ? null : 'reunion:DN:80149:1',
    verificationStatus: status, createdAt: new Date(day)}}, values: values.map(([periodStart, periodEnd]) => ({periodStart, periodEnd}))}
}
test('DN prioritises verification then submission, preserving disjoint periods, instants and PE', t => {
  const a = series('a', 'VERIFIE', 1, [[0, 10], [10, 20], [20, 20]])
  const b = series('b', 'A_CLARIFIER', 2, [[1, 5], [12, 14], [20, 20], [21, 33]])
  const c = series('c', 'NON_VERIFIE', 3, [[30, 40]], true)
  const first = selectDnReadings([c, b, a])
  t.deepEqual(first.get('a'), a.values)
  t.deepEqual(first.get('b'), [])
  t.false(first.has('c'))
  b.source.declaration.verificationStatus = 'VERIFIE'
  t.deepEqual(selectDnReadings([b, a]).get('a'), [])
  t.deepEqual(selectDnReadings([a, b]).get('b'), b.values)
})
