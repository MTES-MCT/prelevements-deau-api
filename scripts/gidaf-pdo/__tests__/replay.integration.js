import {randomInt, randomUUID} from 'node:crypto'
import test from 'ava'
import pg from 'pg'
import {pgPool, prisma} from '../../../db/prisma.js'
import {updatePointPrelevementById} from '../../../lib/models/point-prelevement.js'
import {requireDisposableDatabase} from '../../../lib/util/test-helpers/disposable-database.js'
import {discoverSites} from '../discovery.js'
import {reconcileEstablishment} from '../storage.js'

const enabled = process.env.GIDAF_INTEGRATION_TESTS === '1'
const integration = enabled ? test.serial : test.skip
test.before(() => { if (enabled) requireDisposableDatabase() })
test.after.always(async () => { if (enabled) { await prisma.$disconnect(); await pgPool.end() } })

const year = 2026
function syntheticSite() {
  const code = String(randomInt(8_000_000_000, 9_000_000_000))
  return {code, siret: `9000${code}`, name: `Fixture PDO ${code}`, latitude: -58.5, longitude: -150}
}
const january = {type: 'volume', start: '2026-01-01', end: '2026-01-31', unit: 'm3', value: 17}
const february = {...january, start: '2026-02-01', end: '2026-02-28', value: 13}
const march = {...january, start: '2026-03-01', end: '2026-03-31', value: 14}
function workbook(site, measures = [january]) {
  return {...site, issues: [], points: [{
    name: 'Entrée réseau', flowType: 'PRELEVEMENT', nature: 'AEP', waterBodyType: null,
    longitude: site.longitude, latitude: site.latitude, identifiers: {}, reliable: true, detail: [], measures
  }]}
}

async function fixtureZone(tx, code, type, west, east) {
  const id = randomUUID()
  await tx.$executeRaw`
    INSERT INTO "Zone" (id, name, code, type, coordinates, "updatedAt")
    VALUES (${id}::uuid, ${code}, ${code}, ${type}::"ZoneType",
      ST_Multi(ST_MakeEnvelope(${west}::float8, -59, ${east}::float8, -58, 4326)), now())
  `
  return id
}

async function competingWriterCanLock(pointId) {
  const other = new pg.Client({connectionString: process.env.DATABASE_URL})
  await other.connect()
  try {
    const {rows} = await other.query(
      "SELECT pg_try_advisory_xact_lock(hashtext('volumes-from-index'), hashtext($1)) AS acquired", [pointId])
    return rows[0].acquired
  } finally { await other.end() }
}

async function createForeignValue(tx, {pointId, exploitationId, declarantId, usageId, sourceType, measure}) {
  const declaration = await tx.declaration.create({data: {code: randomUUID().slice(0, 6), declarantUserId: declarantId,
    type: sourceType, waterWithdrawalType: 'fixture', dataSourceType: sourceType === 'gidaf' ? 'SPREADSHEET' : 'MANUAL'}})
  const source = await tx.source.create({data: {declarationId: declaration.id, type: 'DECLARATION', status: 'COMPLETED'}})
  const start = new Date(measure.start)
  const end = new Date(Date.parse(measure.end) + 86_400_000)
  const chunk = await tx.chunk.create({data: {pointPrelevementId: pointId, preleveurUserId: declarantId, exploitationId, usageId,
    flowType: 'PRELEVEMENT', minDate: start, maxDate: end, sourceId: source.id, instructionStatus: 'VALIDATED'}})
  return tx.chunkValue.create({data: {chunkId: chunk.id, periodStart: start, periodEnd: end,
    value: 77, metricTypeCode: 'volume', frequency: '1 month', unit: 'm³'}})
}

integration('la simulation complète de la création s’exécute sous SET TRANSACTION READ ONLY', async t => {
  const site = syntheticSite()
  const plan = await prisma.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`
    return reconcileEstablishment(tx, {site, year, workbook: workbook(site), apply: false})
  })
  t.deepEqual(plan.counts, {establishments: {created: 1}, points: {created: 1}, exploitations: {created: 1}, measures: {created: 1}})
  t.is(await prisma.user.count({where: {id: plan.establishment.declarantId}}), 0)
  t.is(await prisma.pointPrelevement.count({where: {codeAIOT: site.code}}), 0)
})

integration('les jours de rejet conservent leur moyenne source et son historique après correction', async t => {
  const site = syntheticSite()
  const date = '2026-02-01'
  const rollback = new Error('rollback des moyennes de rejet')
  await t.throwsAsync(prisma.$transaction(async tx => {
    const apply = bounds => {
      const row = {type: 'volume', unit: 'm3', value: 848, start: date, end: date, ...(bounds && {dailyRatePeriod: bounds})}
      const source = workbook(site, [row])
      Object.assign(source.points[0], {name: 'Sortie', flowType: 'REJET', nature: null, waterBodyType: 'SUPERFICIELLE'})
      return reconcileEstablishment(tx, {site, year, apply: true, workbook: source})
    }
    const bounds = {start: date, end: '2026-02-28'}
    const first = await apply(bounds)
    t.is(first.measures[0].action, 'created')
    const where = {chunk: {pointPrelevementId: first.points[0].pointId, flowType: 'REJET'}}
    const daily = await tx.chunkValue.findFirstOrThrow({where})
    t.like(daily, {frequency: '1 day', metadata: {dailyRatePeriod: bounds, parameterCode: '1552', sourceUnit: 'm3/j'}})
    t.is((await apply(bounds)).measures[0].action, 'unchanged')
    t.is((await apply(null)).measures[0].action, 'updated')
    const direct = await tx.chunkValue.findFirstOrThrow({where})
    t.is(direct.metadata.dailyRatePeriod, undefined)
    t.not(daily.id, direct.id)
    const previous = await tx.chunkValueReplacement.findFirstOrThrow({where: {replacedChunkValueId: daily.id}})
    t.like(previous.metadata, {dailyRatePeriod: bounds, sourceUnit: 'm3/j', parameterCode: '1552'})
    t.is((await apply(null)).measures[0].action, 'unchanged')
    throw rollback
  }), {is: rollback})
})

integration('deux zones, deux rejeux, une correction historisée et la protection des mesures des déclarants', async t => {
  const site = syntheticSite()
  const empty = syntheticSite()
  const rollback = new Error('rollback des fixtures PDO')
  try {
    await prisma.$transaction(async tx => {
      await fixtureZone(tx, 'dep-997', 'DEPARTEMENT', -152, -149)
      const zoneId = await fixtureZone(tx, `sage-${site.code}`, 'SAGE', -151, -150)
      const other = `ptge-${site.code}`
      const otherZoneId = await fixtureZone(tx, other, 'PTGE', -150.5, -149.5)
      const data = [site, empty, {...syntheticSite(), longitude: -148}].map(s => ({
        codeAIOT: s.code, siret: s.siret, raisonSociale: s.name, latitude: s.latitude, longitude: s.longitude
      }))
      const options = {sleep: async () => {}, fetchImpl: async () => Response.json({
        data, page: 1, total_pages: 1, results: data.length
      })}
      async function fromZone(identifier) {
        const {sites, departments} = await discoverSites(tx, identifier, options)
        t.deepEqual(departments, ['997'])
        t.deepEqual(sites.map(s => s.code).sort(), [site.code, empty.code].sort())
        return sites.find(s => s.code === site.code)
      }
      const discovered = await fromZone(zoneId)
      const apply = (establishment, measures) => reconcileEstablishment(tx,
        {site: establishment, year, apply: true, workbook: workbook(establishment, measures)})
      const first = await apply(discovered)
      t.deepEqual(first.counts, {establishments: {created: 1}, points: {created: 1}, exploitations: {created: 1}, measures: {created: 1}})
      const {pointId, exploitationId} = first.points[0]
      t.false(await competingWriterCanLock(pointId))
      const {declarantId} = first.establishment
      const {usageId} = await tx.declarantPointPrelevement.findUniqueOrThrow({where: {id: exploitationId}})
      const actual = await tx.pointPrelevement.findUniqueOrThrow({where: {id: pointId}})
      t.like(actual, {collectionMode: 'EXTERNAL', nature: 'AEP', waterBodyType: null, name: `${site.code} - Entrée réseau`})
      const invalid = await t.throwsAsync(updatePointPrelevementById(pointId, {nature: 'NAPPE'}, {client: tx}))
      t.is(invalid.status, 400)
      t.regex(invalid.message, /milieu/iu)
      t.like(await tx.pointPrelevement.findUniqueOrThrow({where: {id: pointId}}), {nature: 'AEP', waterBodyType: null})
      const zoneB = await fromZone(other)
      for (const replaySite of [zoneB, discovered]) {
        const replay = await apply(replaySite)
        t.is(replay.establishment.declarantId, declarantId)
        t.like(replay.points[0], {pointId, exploitationId})
        t.deepEqual(replay.counts, {establishments: {unchanged: 1}, points: {unchanged: 1}, exploitations: {unchanged: 1}, measures: {unchanged: 1}})
      }
      const who = {pointId, exploitationId, declarantId, usageId}
      const where = {chunk: {pointPrelevementId: pointId}}
      const previous = await tx.chunkValue.findFirstOrThrow({where})
      const corrected = {...january, value: 0}
      const changed = await apply(site, [corrected])
      t.like(changed.measures[0], {action: 'updated', reason: 'PDO_REVISION'})
      const revised = await tx.chunkValue.findFirstOrThrow({where})
      t.is(revised.value.toString(), '0')
      t.not(revised.id, previous.id)
      const history = await tx.chunkValueReplacement.findMany({where: {pointPrelevementId: pointId}})
      t.is(history.length, 1)
      t.like(history[0], {replacedChunkValueId: previous.id, replacementChunkValueId: revised.id, conflictPolicy: 'GIDAF_PDO_REVISION'})
      t.is(history[0].value.toString(), '17')
      const legacy = await createForeignValue(tx, {...who, sourceType: 'gidaf', measure: february})
      const manual = await createForeignValue(tx, {...who, sourceType: 'saisie-en-ligne', measure: march})
      const conflict = await apply(site, [corrected, february, march])
      t.deepEqual(conflict.measures.map(row => row.action), ['unchanged', 'blocked', 'blocked'])
      for (const result of conflict.measures.slice(1)) t.is(result.reason, 'OTHER_SOURCE_OVERLAP')
      for (const saved of [legacy, manual]) {
        const retained = await tx.chunkValue.findUniqueOrThrow({where: {id: saved.id}})
        t.is(retained.value.toString(), '77')
      }
      t.is(await tx.chunkValue.count({where}), 3)
      t.is(await tx.chunkValueReplacement.count({where: {pointPrelevementId: pointId}}), 1)
      t.is(await tx.pointPrelevement.count({where: {codeAIOT: site.code}}), 1)
      t.is(await tx.declarantPointPrelevement.count({where: {pointPrelevementId: pointId, declarantUserId: declarantId}}), 1)
      const importEmpty = selection => reconcileEstablishment(tx, {site: empty, year, zoneId: selection, apply: true, workbook: null})
      const noAnalysis = await importEmpty(zoneId)
      t.is(noAnalysis.establishment.action, 'created')
      t.deepEqual(noAnalysis.points, [])
      t.deepEqual(noAnalysis.measures, [])
      t.is(await tx.pointPrelevement.count({where: {codeAIOT: empty.code}}), 0)
      t.is(noAnalysis.establishment.zoneAction, 'created')
      const emptyId = noAnalysis.establishment.declarantId
      t.like((await importEmpty(otherZoneId)).establishment, {declarantId: emptyId, action: 'unchanged', zoneAction: 'created'})
      t.like((await importEmpty(otherZoneId)).establishment, {declarantId: emptyId, zoneAction: 'unchanged'})
      const memberships = await tx.declarantZone.findMany({where: {declarantUserId: emptyId}})
      t.deepEqual(memberships.map(row => row.zoneId).sort(), [zoneId, otherZoneId].sort())
      t.is(await tx.declarantPointPrelevement.count({where: {declarantUserId: emptyId}}), 0)
      await checkMeterIndex(t, tx, apply, site, {pointId, exploitationId})
      await checkMeterVolumes(t, tx, apply, site, {pointId, exploitationId})
      const knownMilieu = await updatePointPrelevementById(pointId, {nature: 'NAPPE', waterBodyType: 'SOUTERRAIN'}, {client: tx})
      t.like(knownMilieu, {id: pointId, nature: 'NAPPE', waterBodyType: 'SOUTERRAIN'})
      throw rollback
    }, {timeout: 30_000})
  } catch (error) {
    if (error !== rollback) throw error
  }
  t.is(await prisma.declarant.count({where: {siret: {in: [site.siret, empty.siret]}}}), 0)
})

async function checkMeterIndex(t, tx, apply, site, {pointId, exploitationId}) {
  const meter = `PDO-FIXTURE-${randomUUID()}`
  const reading = {type: 'index', start: '2026-04-04', end: '2026-04-04', value: 212, unit: 'm3', meter}
  const indexFilter = {metricTypeCode: 'index', chunk: {pointPrelevementId: pointId}}
  const noMeter = await apply(site, [reading])
  t.like(noMeter.measures[0], {action: 'blocked', reason: 'METER_NOT_IDENTIFIED'})
  t.is(await tx.chunkValue.count({where: indexFilter}), 0)
  const physical = await tx.compteur.create({data: {serialNumber: meter}})
  const unlinked = await apply(site, [reading])
  t.like(unlinked.measures[0], {action: 'blocked', reason: 'METER_NOT_IDENTIFIED'})
  await tx.meterAllocation.create({data: {
    sourceId: randomUUID(), provider: 'fixture', scope: 'test', compteurId: physical.id, exploitationId
  }})
  const linked = await apply(site, [reading])
  t.is(linked.measures[0].action, 'created')
  const row = await tx.chunkValue.findFirstOrThrow({where: indexFilter, include: {chunk: true}})
  t.like(row.chunk, {compteurId: physical.id, autoCalculateVolumes: false})
  t.is(row.value.toString(), '212')
  t.is(row.periodStart.toISOString(), row.periodEnd.toISOString())
  t.is((await apply(site, [reading])).measures[0].action, 'unchanged')
  t.is(await tx.chunkValue.count({where: indexFilter}), 1)
}

async function checkMeterVolumes(t, tx, apply, site, {pointId, exploitationId}) {
  const allocations = []
  for (const value of [13, 29]) {
    const meter = `PDO-VOLUME-${randomUUID()}`
    const {id} = await tx.compteur.create({data: {serialNumber: meter, meterAllocations: {create: {
      sourceId: randomUUID(), provider: 'fixture', scope: 'test', exploitationId
    }}}})
    allocations.push({id, measure: {type: 'volume', start: '2026-05-01', end: '2026-05-31', unit: 'm3', value, meter}})
  }
  const measures = allocations.map(row => row.measure)
  t.deepEqual((await apply(site, measures)).measures.map(row => row.action), ['created', 'created'])
  t.deepEqual((await apply(site, measures)).measures.map(row => row.action), ['unchanged', 'unchanged'])
  const atPoint = {metricTypeCode: 'volume', chunk: {pointPrelevementId: pointId}}
  const saved = await tx.chunkValue.findMany({where: {...atPoint, periodStart: new Date('2026-05-01')},
    select: {value: true, chunk: {select: {compteurId: true}}}, orderBy: {value: 'asc'}})
  t.deepEqual(saved.map(({value, chunk}) => [chunk.compteurId, value.toString()]),
    allocations.map(({id, measure}) => [id, String(measure.value)]))
  const june = {type: 'volume', start: '2026-06-01', end: '2026-06-30', unit: 'm3', value: 42}
  const ambiguous = await apply(site, [june, {...june, value: 13, meter: measures[0].meter}])
  t.deepEqual(ambiguous.measures.map(row => [row.action, row.reason]),
    [['blocked', 'AGGREGATE_METER_OVERLAP'], ['blocked', 'AGGREGATE_METER_OVERLAP']])
  t.is(await tx.chunkValue.count({where: {...atPoint, periodStart: new Date('2026-06-01')}}), 0)
}
