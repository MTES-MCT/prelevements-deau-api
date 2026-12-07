import test from 'ava'
import {importId, resolveEstablishment, resolvePoint} from '../referential.js'
import {reconcileMeasures} from '../measurements.js'

const site = {code: '0000000123', siret: '90000000000000', name: 'Site de test'}
const declarantId = importId('declarant', site.code)
const resolved = {pointId: importId('point', 'fixture'), name: `${site.code} - Prise`}
const exploitation = {exploitationId: importId('exploitation', 'fixture')}
const january = {type: 'volume', value: 10, unit: 'm3', start: '2026-01-01', end: '2026-01-31'}
const ownSource = importId('source', JSON.stringify([site.code, resolved.pointId, exploitation.exploitationId, 2026, 'volume', null]))
function oldRow(properties = {}) {
  return {id: 'ancienne', chunkId: 'chunk', sourceId: 'autre', declarationType: 'gidaf', flowType: 'PRELEVEMENT', unit: 'm³',
    exploitationId: exploitation.exploitationId, preleveurUserId: declarantId, value: '10.0', metricTypeCode: 'volume',
    periodStart: new Date('2026-01-01'), periodEnd: new Date('2026-02-01'), ...properties}
}
function classify(measures, old, counters = []) {
  const tx = {$queryRaw: () => old, compteur: {findMany: typeof counters === 'function' ? counters : () => counters}}
  return reconcileMeasures(tx, {site, year: 2026, point: {flowType: 'PRELEVEMENT', measures}, declarantId, resolved, exploitation, apply: false})
}

test('la reprise de la valeur existante exige un même intervalle réel, le même titulaire et le même comptage', async t => {
  t.is((await classify([january], [oldRow()]))[0].action, 'matched')
  for (const change of [{periodStart: new Date('2026-01-01T10:00Z')}, {preleveurUserId: null}, {exploitationId: 'autre exploitation'}, {meter: 'autre compteur'}, {unit: 'm3/j'}]) {
    const [result] = await classify([january], [oldRow(change)])
    t.like(result, {action: 'blocked', reason: 'OTHER_SOURCE_OVERLAP'})
    t.is(result.peValues[0].periodStart, (change.periodStart ?? new Date(january.start)).toISOString())
  }
})

test('une correction journalière partielle ne supprime jamais un mois PDO préexistant', async t => {
  const old = oldRow({sourceId: ownSource, provider: 'gidaf-pdo'})
  const days = Array.from({length: 31}, (_, i) => {const day = `2026-01-${String(i + 1).padStart(2, '0')}`; return {...january, start: day, end: day, value: 3}})
  const partial = await classify(days.slice(0, 29), [old])
  t.true(partial.every(row => row.reason === 'INCOMPLETE_PERIOD_REPLACEMENT'))
  const full = await classify(days, [old])
  t.is(full.length, 31)
  t.true(full.every(row => row.action === 'updated' && row.peValues[0].id === old.id))
  const absentDay = [...days.slice(0, 8), ...days.slice(9)]
  t.true((await classify(absentDay, [old])).every(row => row.action === 'blocked'))
})

test('un index exige un seul compteur physique rattaché à l’exploitation', async t => {
  const reading = {...january, type: 'index', end: january.start, meter: 'ABC-123'}
  const historic = oldRow({metricTypeCode: 'index', periodEnd: new Date(january.start), compteurId: 'meter-a', meter: 'ABC-123'})
  t.like((await classify([reading], []))[0], {action: 'blocked', reason: 'METER_NOT_IDENTIFIED'})
  t.like((await classify([reading], [], [{id: 'a'}, {id: 'b'}]))[0], {action: 'blocked', reason: 'AMBIGUOUS_METER'})
  const meters = [{id: 'meter-a'}]
  t.is((await classify([reading], [historic], meters))[0].action, 'matched')
  t.is((await classify([reading], [{...historic, compteurId: null}], meters))[0].action, 'blocked')
})

test('les volumes de deux compteurs distincts se rejouent indépendamment sur le même point', async t => {
  const values = ['A', 'B'].map(meter => ({...january, meter}))
  const lookup = ({where}) => [{id: where.AND[0].OR[0].serialNumber}]
  const saved = oldRow({sourceId: importId('source', JSON.stringify([site.code, resolved.pointId, exploitation.exploitationId, 2026, 'volume', 'A'])),
    provider: 'gidaf-pdo', meter: 'A', compteurId: 'A'})
  const result = await classify(values, [saved], lookup)
  t.like(result[0], {action: 'unchanged', compteurId: 'A'})
  t.like(result[1], {action: 'created', compteurId: 'B', peValues: []})
  t.is((await classify(values, [], []))[0].reason, 'METER_NOT_IDENTIFIED')
  t.like((await classify([january], [saved]))[0], {action: 'blocked', reason: 'OTHER_SOURCE_OVERLAP'})
  t.like((await classify([values[0]], [oldRow()], lookup))[0], {action: 'blocked', reason: 'OTHER_SOURCE_OVERLAP'})
})

test('le total et les relevés par compteur sont bloqués uniquement sur les périodes communes', async t => {
  const partial = {...january, meter: 'A', start: '2026-01-15', end: '2026-01-18', value: 3}
  const february = {...partial, start: '2026-02-01', end: '2026-02-28'}
  for (const measures of [[january, partial, february], [february, partial, january]]) {
    const report = await classify(measures, [], [{id: 'A'}])
    for (const row of report.filter(r => r.start < february.start)) {
      t.like(row, {action: 'blocked', reason: 'AGGREGATE_METER_OVERLAP'})
    }
    t.is(report.find(r => r.start === february.start).action, 'created')
  }
})

test('deux références du même compteur ne créent pas deux séries au cours du même import', async t => {
  const values = ['série affichée', 'identifiant interne'].map(meter => ({...january, meter}))
  const report = await classify(values, [], [{id: 'même-compteur'}])
  t.deepEqual(report.map(row => row.reason), ['METER_ALIAS_OVERLAP', 'METER_ALIAS_OVERLAP'])
})

const refTable = {findUnique: () => null}
function dryActor(rows, changes = {}) {
  return resolveEstablishment({externalReference: refTable, declarant: {findMany: () => rows}}, {...site, ...changes}, {apply: false})
}

test('un SIRET partagé accepte deux créations indépendantes et écarte un rapprochement sans preuve', async t => {
  const actor = {userId: declarantId, sourceId: null, siret: site.siret, socialReason: site.name, user: {deletedAt: null}, declarantRole: 'PRELEVEUR',
    externalReferences: [], pointPrelevements: []}
  const secondCode = '0000000456'
  const shared = {sharedSiretCodes: [site.code, secondCode]}
  t.is((await dryActor([], shared)).action, 'created')
  t.is((await dryActor([actor], shared)).action, 'blocked')
  const firstSite = {...actor, externalReferences: [{externalId: site.code}]}
  t.is((await dryActor([firstSite], shared)).action, 'matched')
  const secondSite = await dryActor([firstSite], {...shared, code: secondCode})
  t.is(secondSite.action, 'created')
  t.not(secondSite.declarantId, declarantId)
  t.is((await dryActor([firstSite], {code: secondCode})).action, 'created')
})

test('deux homonymes normalisés ne peuvent pas revendiquer le même ancien point BLV', async t => {
  const row = {id: 'existing', name: 'Ancien nom inconnu', sourceId: `blv-industriels-icpe-gidaf-${site.code}-puits-a-b-point-d-alimentation`,
    flowType: 'PRELEVEMENT', declarants: [], names: [], externalReferences: []}
  const tx = {externalReference: refTable, pointPrelevement: {findMany: () => [row]}}
  const point = {name: 'Puits A-B', flowType: 'PRELEVEMENT', nature: 'NAPPE', waterBodyType: 'SOUTERRAIN', identifiers: {}}
  const proposal = await resolvePoint(tx, {site, point, declarantId, apply: false, duplicatedSlug: true})
  t.like(proposal, {action: 'blocked', reason: 'AMBIGUOUS_POINT_LABEL', candidates: ['existing']})
})
