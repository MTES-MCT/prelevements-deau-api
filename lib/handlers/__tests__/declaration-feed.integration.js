/* eslint-disable no-await-in-loop -- Cache states and cursor pages are verified in order. */
import process from 'node:process'
import {randomUUID} from 'node:crypto'
import test from 'ava'
import prismaPkg from '@prisma/client'
import {prisma} from '../../../db/prisma.js'
import {requireDisposableDatabase} from '../../util/test-helpers/disposable-database.js'
import {refreshChunkValueSummaries} from '../../services/chunk-value-summaries.js'
import {listSourcesForAdmin, listSourcesForInstructor} from '../../services/instructor-sources.js'
import {buildDeclarantDeclarationFeed, decodeDeclarationFeedCursor} from '../declaration-feed.js'

const enabled = process.env.METER_INTEGRATION_TESTS === '1'
const integration = enabled ? test.serial : test.skip
const queries = []
let database
test.before(() => {
  if (!enabled) return
  requireDisposableDatabase()
  database = new prismaPkg.PrismaClient({adapter: globalThis.prismaAdapter, log: [{level: 'query', emit: 'event'}]})
  database.$on('query', query => queries.push(query))
})
test.after.always(async () => {
  await database?.$disconnect()
  await prisma.$disconnect()
  await globalThis.pgPool?.end()
})

async function createFixture(client) {
  const usage = await client.sandreWaterUse.findUniqueOrThrow({where: {code: '0'}})
  const actors = await Promise.all([0, 1].map(() => client.user.create({data: {
    role: 'DECLARANT', declarant: {create: {declarantRole: 'PRELEVEUR', preleveurType: 'AUTRE'}}
  }})))
  const declarations = []
  for (const [index, createdAt] of ['2026-03-01', '2026-01-01', '2026-04-01'].entries()) {
    declarations.push(await client.declaration.create({data: {
      code: randomUUID().slice(0, 6), type: 'synthetic-file', dataSourceType: 'SPREADSHEET',
      waterWithdrawalType: 'WITHDRAWAL', processingStatus: 'COMPLETED',
      declarantUserId: actors[index === 2 ? 1 : 0].id, createdAt: new Date(createdAt),
      source: {create: {type: 'DECLARATION', status: 'COMPLETED'}}
    }, include: {source: true}}))
  }
  const telemetry = await client.source.create({data: {
    type: 'API', status: 'COMPLETED', createdAt: new Date('2026-02-01'),
    metadata: {calculationStrategy: 'METER', totalWaterVolumeWithdrawn: 999}
  }})
  const chunks = []
  const specs = [
    {sourceId: declarations[0].source.id, count: 2, native: true},
    {sourceId: declarations[0].source.id, count: 3},
    {sourceId: declarations[0].source.id, count: 0},
    {sourceId: declarations[1].source.id, count: 5},
    {sourceId: declarations[2].source.id, count: 6},
    {sourceId: telemetry.id, count: 4, calculationStrategy: 'METER', preleveurUserId: actors[0].id},
    {sourceId: telemetry.id, count: 7, calculationStrategy: 'METER', preleveurUserId: actors[1].id}
  ]
  for (const spec of specs) {
    const {count, native, ...fields} = spec
    const chunk = await client.chunk.create({data: {
      ...fields, usageId: usage.id, instructionStatus: 'VALIDATED',
      minDate: new Date('2026-01-01'), maxDate: new Date('2026-01-31'),
      createdAt: new Date(Date.UTC(2026, 0, chunks.length + 1)),
      metadata: {nativeTemporal: Boolean(native), totalWaterVolumeWithdrawn: count}
    }})
    if (count) await client.chunkValue.createMany({data: Array.from({length: count}, (_, index) => ({
      chunkId: chunk.id, metricTypeCode: 'volume', unit: 'm³', frequency: '1 day', value: '1.25',
      periodStart: new Date(Date.UTC(2026, 0, index + 1)), periodEnd: new Date(Date.UTC(2026, 0, index + 2))
    }))})
    chunks.push({...chunk, expectedCount: count})
  }
  const user = {id: actors[0].id, role: 'DECLARANT', declarant: {declarantRole: 'PRELEVEUR'}}
  const feed = options => buildDeclarantDeclarationFeed({
    user, includeMeta: false, limit: 2, client,
    findReadableDeclarantUserIds: async () => [user.id],
    decorateDeclarationTypes: async rows => rows,
    ...options
  })
  return {declarations, telemetry, chunks, feed}
}

async function fixture(run) {
  const rollback = new Error('ROLLBACK_DECLARATION_FEED')
  try {
    await database.$transaction(async client => {
      await run(client, await createFixture(client))
      throw rollback
    }, {timeout: 30000})
  } catch (error) { if (error !== rollback) throw error }
}

integration('feed SQL : comptes exacts natifs et historiques, sans agrégation globale ni lecture hors page ou droits', async t => {
  await fixture(async (client, {declarations, telemetry, chunks, feed}) => {
    const selectedChunks = [chunks[0], chunks[1], chunks[2], chunks[5]]
    let cold
    for (const state of ['cold', 'warm', 'stale']) {
      if (state === 'warm') await refreshChunkValueSummaries(chunks.map(chunk => chunk.id), {client})
      if (state === 'stale') {
        await client.chunkValueSummary.update({where: {chunkId: chunks[0].id}, data: {valid: false, valueCount: 999n}})
        await client.chunkValueSummary.update({where: {chunkId: chunks[1].id}, data: {formatVersion: 0, valueCount: 999n}})
      }
      const summaries = await client.chunkValueSummary.findMany({orderBy: {chunkId: 'asc'}})
      queries.length = 0
      const response = await feed()
      const feedQueries = [...queries]
      if (state === 'cold') cold = response
      else t.deepEqual(response, cold)
      t.deepEqual(response.data.map(row => row.id), [`declaration-${declarations[0].id}`, `telemetry-${telemetry.id}`])
      t.deepEqual(response.data.flatMap(row => row.source.chunks.map(chunk => [chunk.id, chunk._count.chunkValues])),
        selectedChunks.map(chunk => [chunk.id, chunk.expectedCount]))
      t.deepEqual(response.data[0].declaration.source.chunks, response.data[0].source.chunks)
      t.is(response.data[1].source.metadata.totalWaterVolumeWithdrawn, 4)
      t.true(response.meta.pagination.hasNext)
      t.false(feedQueries.some(query => query.query.includes('_aggr_count_chunkValues')))
      const countQueries = feedQueries.filter(query => query.query.includes('COALESCE(s."valueCount"'))
      t.is(countQueries.length, 1)
      t.deepEqual(JSON.parse(countQueries[0].params), [[chunks[1].id, chunks[2].id], 1, ...selectedChunks.map(chunk => chunk.id)])
      t.deepEqual(await client.chunkValueSummary.findMany({orderBy: {chunkId: 'asc'}}), summaries)
    }
  })
})

integration('feed SQL : curseur et page vide ne comptent que les séries effectivement retournées', async t => {
  await fixture(async (_client, {declarations, chunks, feed}) => {
    const first = await feed()
    queries.length = 0
    const second = await feed({cursor: decodeDeclarationFeedCursor(first.meta.pagination.nextCursor)})
    t.deepEqual(second.data.map(row => row.id), [`declaration-${declarations[1].id}`])
    t.is(second.data[0].source.chunks[0]._count.chunkValues, 5)
    t.false(second.meta.pagination.hasNext)
    const countQueries = queries.filter(query => query.query.includes('COALESCE(s."valueCount"'))
    t.is(countQueries.length, 1)
    t.deepEqual(JSON.parse(countQueries[0].params), [[chunks[3].id], 1, chunks[3].id])
    queries.length = 0
    const empty = await feed({kinds: []})
    t.deepEqual(empty.data, [])
    t.false(queries.some(query => query.query.includes('ChunkValue')))
  })
})

integration('les paramètres du suivi détaillé respectent la zone agent, le sens et les valeurs réellement présentes', async t => {
  await fixture(async (client, {declarations, chunks, feed}) => {
    const {id, source, code} = declarations[0]
    await client.declaration.update({where: {id}, data: {type: 'reunion_multi_param'}})
    await client.source.update({where: {id: source.id}, data: {metadata: {nativeTemporal: true}}})
    const zoneId = randomUUID()
    await client.$executeRaw`INSERT INTO "Zone" (id,code,type,name,coordinates,"createdAt","updatedAt")
      VALUES (${zoneId}::uuid, ${zoneId}, 'SAGE', 'Résumé synthétique',
        ST_Multi(ST_GeomFromText('POLYGON((0 0,0 1,1 1,1 0,0 0))',4326)), CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`
    const visible = await client.pointPrelevement.create({data: {name: randomUUID(), waterBodyType: 'SUPERFICIELLE',
      flowType: 'PRELEVEMENT', zones: {create: {zoneId}}}})
    const other = await client.pointPrelevement.create({data: {name: randomUUID(), waterBodyType: 'SUPERFICIELLE', flowType: 'REJET'}})
    for (const [i, parameter] of ['volume', 'volume', 'température'].entries()) {
      await client.chunk.update({where: {id: chunks[i].id}, data: {
        pointPrelevementId: i === 1 ? other.id : visible.id,
        metadata: {nativeTemporal: true, parameter, unit: 'm³', commentaire: 'non transmis'}
      }})
    }
    const prelevement = {parameter: 'volume', flowType: 'PRELEVEMENT', unit: 'm³'}
    const rejet = {parameter: 'volume', flowType: 'REJET', unit: 'm³'}
    const filters = {view: 'summary', dossierNumber: code}
    const admin = await listSourcesForAdmin(filters, {client})
    t.deepEqual(admin.items[0].nativeParameters, [prelevement, rejet])
    const instructor = await listSourcesForInstructor({...filters, zoneIds: [zoneId]}, {client})
    t.deepEqual(instructor.items[0].nativeParameters, [prelevement])
    queries.length = 0
    const response = await feed({kinds: ['SPREADSHEET']})
    t.is(queries.filter(query => query.query.includes('ChunkValue')).length, 1)
    t.deepEqual(response.data[0].source.nativeParameters, [prelevement, rejet])
    t.deepEqual(response.data[0].declaration.source.nativeParameters, [prelevement, rejet])
    t.false(JSON.stringify(response).includes('non transmis'))
    t.deepEqual(response.data[1].source.nativeParameters, [{parameter: 'volume', flowType: null, unit: 'm³'}])
    await client.chunk.update({where: {id: chunks[1].id}, data: {
      instructionStatus: 'REJECTED', pointPrelevementId: visible.id, seriesKey: 's1', maxDate: new Date('2026-02-01')
    }})
    await client.chunk.update({where: {id: chunks[0].id}, data: {seriesKey: 's1:dn-selection'}})
    const replacement = (await feed()).data[0].source
    t.deepEqual(replacement.nativeParameters, [prelevement])
    const scoped = (await listSourcesForInstructor({...filters, zoneIds: [zoneId]}, {client})).items[0]
    for (const listSource of [replacement, scoped]) {
      const current = listSource.chunks.find(c => c.seriesKey === 's1:dn-selection')
      const previous = listSource.chunks.find(c => c.seriesKey === 's1')
      t.is(current.pointPrelevementId, visible.id)
      t.is(previous.pointPrelevementId, visible.id)
      t.is(current.instructionStatus, 'VALIDATED')
      t.is(previous.instructionStatus, 'REJECTED')
      t.true(previous.maxDate > current.maxDate)
    }
    await client.declaration.update({where: {id}, data: {type: 'reunion-multi-param'}})
    await client.chunk.update({where: {id: chunks[1].id}, data: {instructionStatus: 'PENDING', flowType: 'PRELEVEMENT'}})
    t.deepEqual((await feed()).data[0].source.nativeParameters, [prelevement])
    // Classic templates may contain only an index and its computed volume.
    // Even stale import metadata must not turn a computed volume into a submitted one.
    await client.declaration.update({where: {id}, data: {type: 'template-file'}})
    await client.chunk.update({where: {id: chunks[0].id}, data: {metadata: {}, flowType: 'PRELEVEMENT'}})
    await client.chunk.update({where: {id: chunks[1].id}, data: {metadata: {}, flowType: 'REJET', pointPrelevementId: other.id}})
    const readings = await client.chunkValue.findMany({where: {chunkId: chunks[0].id}})
    await client.chunkValue.update({where: {id: readings[0].id}, data: {metricTypeCode: 'index', unit: 'm3'}})
    await client.chunkValue.update({where: {id: readings[1].id}, data: {valueKind: 'COMPUTED'}})
    queries.length = 0
    const model = await feed({kinds: ['SPREADSHEET']})
    t.is(queries.filter(query => query.query.includes('ChunkValue')).length, 1)
    const index = {parameter: 'index', flowType: 'PRELEVEMENT', unit: 'm3'}
    t.deepEqual(model.data[0].source.nativeParameters, [index, rejet])
    const scopedModel = await listSourcesForInstructor({...filters, zoneIds: [zoneId]}, {client})
    t.deepEqual(scopedModel.items[0].nativeParameters, [index])
    for (const type of ['gidaf', 'extract-aquasys', 'unknown']) {
      await client.declaration.update({where: {id}, data: {type}})
      const file = (await feed()).data[0].source
      t.deepEqual(file.nativeParameters, [index, rejet])
      t.false(file.chunks.some(chunk => Object.hasOwn(chunk, 'seriesKey') || Object.hasOwn(chunk, 'singleMeasurement')))
      t.deepEqual((await listSourcesForInstructor({...filters, zoneIds: [zoneId]}, {client})).items[0].nativeParameters, [index])
    }
  })
})
