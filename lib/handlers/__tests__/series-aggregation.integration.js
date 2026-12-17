/* eslint-disable no-await-in-loop -- Synthetic fixtures share a guarded transaction that always rolls back. */
import process from 'node:process'
import {randomUUID} from 'node:crypto'
import test from 'ava'

import {prisma} from '../../../db/prisma.js'
import {getAggregationSeriesScope, listSeries} from '../../models/series.js'
import {parametersConfig} from '../../parameters-config.js'
import {refreshChunkValueSummaries} from '../../services/chunk-value-summaries.js'
import {requireDisposableDatabase} from '../../util/test-helpers/disposable-database.js'
import {getAggregatedSeriesHandler, getAggregatedValuesFromSql, getDailyChartAggregation, hasExactMeterPeriods} from '../series-aggregation.js'

const integration = process.env.METER_INTEGRATION_TESTS === '1' ? test.serial : test.skip

test.before(() => {
  if (process.env.METER_INTEGRATION_TESTS === '1') requireDisposableDatabase()
})
test.after.always(async () => {
  await prisma.$disconnect()
  await globalThis.pgPool?.end()
})

async function rollbackFixtures(operation) {
  const rollback = new Error('ROLLBACK_AGGREGATION_FIXTURES')
  try {
    await prisma.$transaction(async client => {
      await operation(client)
      throw rollback
    }, {timeout: 60000})
  } catch (error) {
    if (error !== rollback) throw error
  }
}

async function createFixture(client) {
  const usage = await client.sandreWaterUse.create({data: {code: `a${randomUUID().slice(0, 12)}`, kind: 'USAGE', label: 'Usage agrégation synthétique'}})
  const source = await client.source.create({data: {type: 'API', status: 'COMPLETED'}})
  const point = await client.pointPrelevement.create({data: {name: `Agrégation ${randomUUID()}`, waterBodyType: 'SUPERFICIELLE', flowType: 'PRELEVEMENT'}})
  return {usage, source, point}
}

async function createChunk(client, fixture, {id, strategy = 'GENERIC', preleveurUserId, status = 'VALIDATED', metadata, values}) {
  return client.chunk.create({data: {
    id,
    sourceId: fixture.source.id, pointPrelevementId: fixture.point.id, usageId: fixture.usage.id,
    calculationStrategy: strategy, preleveurUserId, instructionStatus: status, metadata,
    minDate: new Date('2020-01-01Z'), maxDate: new Date('2027-01-01Z'),
    chunkValues: {create: values.map(value => ({
      metricTypeCode: 'volume', unit: 'm³', frequency: strategy === 'METER' ? 'irregular' : '1 month',
      valueKind: strategy === 'METER' ? 'COMPUTED' : 'DECLARED', ...value,
      periodStart: new Date(value.periodStart), periodEnd: new Date(value.periodEnd)
    }))}
  }})
}

function assertEquivalentValues(t, actual, expected, label) {
  t.deepEqual(actual.map(row => row.date), expected.map(row => row.date), label)
  for (const [index, row] of actual.entries()) {
    const reference = expected[index].value
    t.true(Math.abs(row.value - reference) <= Math.max(1e-9, Math.abs(reference) * 1e-12), `${label}: ${row.date}, ${row.value} / ${reference}`)
  }
}

// The HTTP handler uses the shared client. Forward its reads into the fixture
// transaction so the complete handler runs real SQL without committing data.
async function withHandlerTransaction(client, operation) {
  const reads = [
    [prisma.pointPrelevement, 'findMany', client.pointPrelevement],
    [prisma.user, 'findFirst', client.user],
    [prisma.declarantPointPrelevement, 'findMany', client.declarantPointPrelevement],
    [prisma.declarantCollecteurExploitation, 'findMany', client.declarantCollecteurExploitation],
    [prisma.chunkValue, 'groupBy', client.chunkValue],
    [prisma.chunkValue, 'findMany', client.chunkValue],
    [prisma, '$executeRaw', client],
    [prisma, '$transaction', {async $transaction(queries) {
      const results = []
      for (const query of queries) results.push(await query)
      return results
    }}],
    [prisma, '$queryRaw', client],
    [prisma, '$queryRawUnsafe', client]
  ].map(([target, method, transactionTarget]) => ({
    target, method, original: target[method], replacement: transactionTarget[method].bind(transactionTarget)
  }))
  try {
    for (const {target, method, replacement} of reads) target[method] = replacement
    return await operation()
  } finally {
    for (const {target, method, original} of reads) target[method] = original
  }
}

const native = {nativeTemporal: true, timezone: 'Indian/Reunion', valueType: 'instantaneous'}
function instant(metricTypeCode, periodStart, value, unit = parametersConfig[metricTypeCode].unit) {
  return {metricTypeCode, periodStart, periodEnd: periodStart, unit, value, frequency: 'instant', metadata: native}
}

integration('les synthèses des 14 métriques conservent les valeurs et métadonnées du calcul brut', async t => {
  await rollbackFixtures(async client => {
    const fixture = await createFixture(client)
    const user = {role: 'ADMIN'}
    const pointIds = [fixture.point.id]
    const chunks = []
    for (const [metricTypeCode, config] of Object.entries(parametersConfig)) {
      const cumulative = config.valueType === 'cumulative'
      const values = cumulative
        ? [['2026-01-01Z', '2026-01-02Z', '1.234567890123456'], ['2026-01-02Z', '2026-01-02T03:00Z', '2']]
          .map(([periodStart, periodEnd, value]) => ({metricTypeCode, periodStart, periodEnd, value, frequency: 'irregular'}))
        : [instant(metricTypeCode, '2025-12-31T20:00Z', '1.234567890123456'),
          instant(metricTypeCode, '2026-01-01T19:59Z', '2'), instant(metricTypeCode, '2026-01-01T20:00Z', '7')]
      const chunk = await createChunk(client, fixture, {values, metadata: cumulative ? {} : native})
      chunks.push(chunk.id)
    }
    await refreshChunkValueSummaries(chunks, {client})
    await withHandlerTransaction(client, async () => {
      const read = async query => {
        let response
        await getAggregatedSeriesHandler({query, user}, {send(body) { response = body }})
        return response
      }
      for (const [metricTypeCode, config] of Object.entries(parametersConfig)) {
        const query = {metricTypeCode, startDate: '2026-01-01', endDate: '2026-01-02', aggregationFrequency: '1 month'}
        const result = await getDailyChartAggregation({...query, pointIds, user, client,
          spatialOperator: config.defaultSpatialOperator, temporalOperator: config.defaultTemporalOperator})
        t.is(result?.seriesCount, 1, metricTypeCode)
        const detailed = await read({...query, pointIds: fixture.point.id})
        const chart = await read({...query, pointIds: fixture.point.id, view: 'chart'})
        const {points, ...metadata} = detailed.metadata
        t.is(points.length, 1)
        t.deepEqual(chart.metadata, metadata, metricTypeCode)
        t.deepEqual(chart.values, detailed.values, metricTypeCode)
        t.deepEqual(result.values, detailed.values, metricTypeCode)
      }
    })
  })
})

integration('synthèses journalières : jours locaux, doublons, changement de statut, d’unité et de valeur', async t => {
  await rollbackFixtures(async client => {
    const fixture = await createFixture(client)
    const read = options => getDailyChartAggregation({client, pointIds: [fixture.point.id], user: {role: 'ADMIN'},
      metricTypeCode: 'index', aggregationFrequency: '1 day', spatialOperator: null, temporalOperator: 'max', ...options})
    const values = [instant('index', '2025-12-31T20:00Z', '4'), instant('index', '2026-01-01T19:59Z', '8'),
      instant('index', '2026-01-01T20:00Z', '21')]
    const chunk = await createChunk(client, fixture, {metadata: native, values})
    t.is(await read(), null)
    await refreshChunkValueSummaries([chunk.id], {client})
    for (const [temporalOperator, value] of [['mean', 6], ['min', 4], ['max', 8]]) {
      const result = await read({temporalOperator, endDate: '2026-01-01'})
      t.deepEqual(result.values, [{date: '2026-01-01', value}])
      t.like(result.nativePolicy, {unit: 'm³', timezone: 'Indian/Reunion', nativeOnly: true})
    }
    t.deepEqual((await read({startDate: '2026-01-02'})).values, [{date: '2026-01-02', value: 21}])
    t.is((await read({pointFlowType: 'REJET'})).seriesCount, 0)
    t.is((await read({exploitationId: randomUUID()})).seriesCount, 0)
    // A legacy string flag does not match the typed Prisma filter for instants.
    await client.chunk.update({where: {id: chunk.id}, data: {metadata: {...native, nativeTemporal: 'true'}}})
    t.is(await read({startDate: '2026-01-01'}), null)
    await client.chunk.update({where: {id: chunk.id}, data: {metadata: native}})
    const other = await createChunk(client, fixture, {metadata: native, values: [values[0]]})
    await refreshChunkValueSummaries([other.id], {client})
    t.is(await read(), null)
    await client.chunkValue.updateMany({where: {chunkId: other.id}, data: {unit: 'L'}})
    await refreshChunkValueSummaries([other.id], {client})
    t.is(await read({startDate: '2026-01-02'}), null)
    await client.chunk.update({where: {id: other.id}, data: {instructionStatus: 'REJECTED'}})
    t.is((await read()).seriesCount, 1)
    await client.chunkValue.updateMany({where: {chunkId: chunk.id}, data: {value: 32}})
    t.is(await read(), null)
    await refreshChunkValueSummaries([chunk.id], {client})
    t.is((await read()).values[0].value, 32)
    await client.source.update({where: {id: fixture.source.id}, data: {status: 'PROCESSING'}})
    t.is((await read()).seriesCount, 0)
  })
})

integration('les moyennes hebdomadaires restent identiques au dernier chiffre après une reprise', async t => {
  await rollbackFixtures(async client => {
    const fixture = await createFixture(client)
    const values = Array.from({length: 84}, (_, index) =>
      instant('température', new Date(Date.UTC(2026, 0, index + 1)), String((index * 17 % 293) / 10)))
    const chunk = await createChunk(client, fixture, {metadata: native, values})
    const args = {client, pointIds: [fixture.point.id], user: {role: 'ADMIN'}, metricTypeCode: 'température',
      aggregationFrequency: '1 week', spatialOperator: parametersConfig.température.defaultSpatialOperator, temporalOperator: 'mean'}
    const raw = await getAggregatedValuesFromSql({...args, chunkIds: [chunk.id]})
    t.true(raw.length >= 12)
    await refreshChunkValueSummaries([chunk.id], {client})
    t.deepEqual((await getDailyChartAggregation(args)).values, raw)
  })
})

integration('débits classiques : la fin UTC détermine le jour, les mesures du point ne se somment pas', async t => {
  await rollbackFixtures(async client => {
    const fixture = await createFixture(client)
    const chunks = []
    for (const metricTypeCode of ['débit', 'débit prélevé']) {
      const values = [['2025-12-31T23:59Z', '2026-01-01Z', '8'], ['2026-01-01T23:00Z', '2026-01-01T23:59Z', '4'],
        ['2026-01-01T23:59Z', '2026-01-02Z', '2']]
        .map(([periodStart, periodEnd, value]) => ({metricTypeCode, periodStart, periodEnd, value, frequency: '1 hour', unit: 'L/s'}))
      chunks.push((await createChunk(client, fixture, {values})).id)
    }
    await refreshChunkValueSummaries(chunks, {client})
    const args = {client, pointIds: [fixture.point.id], user: {role: 'ADMIN'}, metricTypeCode: 'débit',
      spatialOperator: 'sum', temporalOperator: 'mean'}
    t.deepEqual((await getDailyChartAggregation({...args, aggregationFrequency: '1 hour'})).values,
      [{date: '2026-01-01', value: 6}, {date: '2026-01-02', value: 2}])
    t.deepEqual((await getDailyChartAggregation({...args, aggregationFrequency: '1 month'})).values,
      [{date: '2026-01', value: 4}])
  })
})

integration('moyenne, minimum et maximum sur des jours inégaux : chaque jour renseigné a le même poids', async t => {
  await rollbackFixtures(async client => {
    const fixture = await createFixture(client)
    for (const [metricTypeCode, config] of Object.entries(parametersConfig)) {
      if (config.valueType !== 'instantaneous' || metricTypeCode === 'index') continue
      const values = [instant(metricTypeCode, '2025-12-31T20:00Z', '0'),
        instant(metricTypeCode, '2026-01-01T19:59Z', '9'), instant(metricTypeCode, '2026-01-01T20:00Z', '3')]
      const chunk = await createChunk(client, fixture, {metadata: native, values})
      const options = {client, pointIds: [fixture.point.id], chunkIds: [chunk.id], user: {role: 'ADMIN'},
        metricTypeCode, spatialOperator: config.defaultSpatialOperator}
      await refreshChunkValueSummaries([chunk.id], {client})
      for (const [temporalOperator, dailyValue, weeklyValue] of [['mean', 4.5, 3.75], ['min', 0, 0], ['max', 9, 9]]) {
        for (const [aggregationFrequency, expected] of [
          ['1 day', [{date: '2026-01-01', value: dailyValue}, {date: '2026-01-02', value: 3}]],
          ['1 week', [{date: '2026-W01', value: weeklyValue}]]
        ]) {
          const args = {...options, temporalOperator, aggregationFrequency}
          t.deepEqual((await getDailyChartAggregation(args)).values, expected, metricTypeCode)
          t.deepEqual(await getAggregatedValuesFromSql(args), expected, metricTypeCode)
        }
      }
    }
  })
})

integration('piézométrie multi-points : une seule courbe avec tous les relevés, mêmes jours et extrêmes que le calcul brut', async t => {
  await rollbackFixtures(async client => {
    const owner = await client.user.create({data: {role: 'DECLARANT',
      declarant: {create: {declarantRole: 'PRELEVEUR', preleveurType: 'IRRIGANT'}}}})
    const metricTypeCode = 'niveau piézométrique'
    const fixtures = [await createFixture(client), await createFixture(client)]
    const chunkIds = []
    const addChunk = async (fixture, readings) => {
      const values = readings.map(([time, value]) => instant(metricTypeCode, time, String(value)))
      const chunk = await createChunk(client, fixture, {preleveurUserId: owner.id, metadata: native, values})
      chunkIds.push(chunk.id)
    }
    for (const {point, usage} of fixtures) {
      await client.declarantPointPrelevement.create({data: {
        declarantUserId: owner.id, pointPrelevementId: point.id, usageId: usage.id
      }})
    }

    await addChunk(fixtures[0], [['2025-12-31T20:00Z', -202.18], ['2026-01-01T19:45Z', 0], ['2026-01-01T20:00Z', 0.02]])
    await addChunk(fixtures[1], [['2025-12-31T20:00Z', 649.36]])
    await refreshChunkValueSummaries(chunkIds, {client})
    const options = {client, pointIds: fixtures.map(({point}) => point.id), preleveurId: owner.id, user: owner,
      metricTypeCode, startDate: '2026-01-01', endDate: '2026-01-02', spatialOperator: null, aggregationFrequency: '1 week'}
    for (const [temporalOperator, value] of [['mean', ((649.36 - 202.18) / 3 + 0.02) / 2], ['min', -202.18], ['max', 649.36]]) {
      const result = await getDailyChartAggregation({...options, temporalOperator})
      t.is(result.seriesCount, 2)
      assertEquivalentValues(t, result.values, [{date: '2026-W01', value}], temporalOperator)
      t.deepEqual(result.values, await getAggregatedValuesFromSql({...options, chunkIds, temporalOperator}))
    }

    // Only overlapping chunks of the same point require checking raw timestamps.
    await addChunk(fixtures[0], [['2025-12-31T20:00Z', 25]])
    await refreshChunkValueSummaries(chunkIds, {client})
    t.is(await getDailyChartAggregation({...options, temporalOperator: 'mean'}), null)
    t.deepEqual((await getDailyChartAggregation({...options, startDate: '2026-01-02', temporalOperator: 'mean'})).values,
      [{date: '2026-W01', value: 0.02}])
  })
})

integration('débits : somme des agrégats journaliers par point, même si les pics sont décalés', async t => {
  await rollbackFixtures(async client => {
    const owner = await client.user.create({data: {role: 'DECLARANT',
      declarant: {create: {declarantRole: 'PRELEVEUR', preleveurType: 'IRRIGANT'}}}})
    for (const isNative of [true, false]) {
      const pointIds = []
      const chunkIds = []
      for (const readings of [[2, 5, 0], [8, 1]]) {
        const fixture = await createFixture(client)
        pointIds.push(fixture.point.id)
        await client.declarantPointPrelevement.create({data: {
          declarantUserId: owner.id, pointPrelevementId: fixture.point.id, usageId: fixture.usage.id
        }})
        const values = readings.map((reading, index) => {
          const time = Date.UTC(2026, 0, 1, isNative ? -4 : 0, index * 15)
          const value = instant('débit', new Date(time), String(reading))
          return isNative ? value : {...value, periodStart: new Date(time - 900000), frequency: '15 minutes', metadata: {}}
        })
        const chunk = await createChunk(client, fixture, {preleveurUserId: owner.id, metadata: isNative ? native : {}, values})
        chunkIds.push(chunk.id)
      }
      await refreshChunkValueSummaries(chunkIds, {client})
      for (const [temporalOperator, value] of [['mean', 41 / 6], ['min', 1], ['max', 13]]) {
        const options = {client, pointIds, preleveurId: owner.id, user: owner, metricTypeCode: 'débit',
          aggregationFrequency: '1 day', startDate: '2026-01-01', endDate: '2026-01-01',
          temporalOperator, spatialOperator: 'sum'}
        const expected = [{date: '2026-01-01', value}]
        t.deepEqual((await getDailyChartAggregation(options)).values, expected)
        t.deepEqual(await getAggregatedValuesFromSql({...options, chunkIds}), expected)
      }
    }
  })
})

integration('débits : les extrema journaliers complètent les mesures brutes uniquement pour le bon opérateur', async t => {
  await rollbackFixtures(async client => {
    const fixture = await createFixture(client)
    const start = '2026-01-01T20:00Z'
    const end = '2026-01-02T20:00Z'
    const unit = 'm³/h'
    const raw = await createChunk(client, fixture, {metadata: native, values: [
      instant('débit', start, '-2', unit), instant('débit', '2026-01-01T21:00Z', '18002', unit),
      instant('débit', end, '8', unit)
    ]})
    const extreme = (valueType, value) => createChunk(client, fixture, {
      metadata: {...native, valueType}, values: [{
        metricTypeCode: 'débit', periodStart: start, periodEnd: end, value, frequency: '1 day', unit, metadata: native
      }]
    })
    const minimum = await extreme('minimum', '-7')
    const maximum = await extreme('maximum', '18008')
    // Another parameter with no summary is not a fourth kind of flow.
    await createChunk(client, fixture, {metadata: {...native, valueType: 'cumulative'}, values: [{periodStart: start, periodEnd: end, value: '12'}]})
    const read = async () => withHandlerTransaction(client, async () => {
      for (const [temporalOperator, value, seriesCount] of [['mean', 9000, 1], ['min', -7, 2], ['max', 18008, 2]]) {
        const query = {metricTypeCode: 'débit', pointIds: fixture.point.id, view: 'chart', temporalOperator, aggregationFrequency: '1 day'}
        const run = async filters => {
          let response
          await getAggregatedSeriesHandler({query: {...query, ...filters}, user: {role: 'ADMIN'}}, {send(body) { response = body }})
          return response
        }
        const result = await run({})
        t.deepEqual(result.values, [{date: '2026-01-02', value}, {date: '2026-01-03', value: 8}])
        t.like(result.metadata, {unit, seriesCount, timezone: 'Indian/Reunion', temporalOperator})
        t.deepEqual((await run({startDate: '2026-01-03'})).values, [{date: '2026-01-03', value: 8}])
      }
    })
    await read()
    await refreshChunkValueSummaries([raw.id, minimum.id, maximum.id], {client})
    await read()
    await client.chunkValue.updateMany({where: {chunkId: maximum.id}, data: {unit: 'L/s'}})
    const error = await t.throwsAsync(read())
    t.is(error.status, 400)
    t.regex(error.message, /unités différentes/)
  })
})

integration('débits : regroupe les lots successifs d’une même série et somme les suivis distincts du point', async t => {
  await rollbackFixtures(async client => {
    const fixture = await createFixture(client)
    const chunkIds = []
    for (const [detailPointSuivi, profondeur, readings] of [
      ['A', 1, [[0, 1], [1, 2]]],
      [' A ', '01.00', [[2, 9]]],
      ['A', 2, [[0, 3]]],
      ['B', 1, [[0, 10]]]
    ]) {
      const values = readings.map(([hour, value]) => instant('débit', new Date(Date.UTC(2026, 0, 1, hour)), String(value)))
      const chunk = await createChunk(client, fixture, {metadata: {...native, detailPointSuivi, profondeur}, values})
      chunkIds.push(chunk.id)
    }
    await refreshChunkValueSummaries(chunkIds, {client})
    for (const [temporalOperator, value] of [['mean', 17], ['min', 14], ['max', 22]]) {
      const args = {client, pointIds: [fixture.point.id], user: {role: 'ADMIN'}, metricTypeCode: 'débit',
        aggregationFrequency: '1 day', temporalOperator, spatialOperator: 'sum'}
      const expected = [{date: '2026-01-01', value}]
      t.deepEqual((await getDailyChartAggregation(args)).values, expected)
      t.deepEqual(await getAggregatedValuesFromSql({...args, chunkIds}), expected)
    }
  })
})

integration('débits de 21 points : parité avec le brut, filtre préleveur et délégations actuelles du collecteur', async t => {
  await rollbackFixtures(async client => {
    const owner = await client.user.create({data: {role: 'DECLARANT',
      declarant: {create: {declarantRole: 'PRELEVEUR', preleveurType: 'IRRIGANT'}}}})
    const collector = await client.user.create({data: {role: 'DECLARANT',
      declarant: {create: {declarantRole: 'COLLECTEUR'}}}, include: {declarant: true}})
    const pointIds = []
    const chunkIds = []
    const delegated = []
    for (let index = 0; index < 21; index++) {
      const fixture = await createFixture(client)
      pointIds.push(fixture.point.id)
      const link = await client.declarantPointPrelevement.create({data: {
        declarantUserId: owner.id, pointPrelevementId: fixture.point.id, usageId: fixture.usage.id
      }})
      if (index < 3) {
        await client.declarantCollecteurExploitation.create({data: {
          collecteurUserId: collector.id, exploitationId: link.id
        }})
        delegated.push(link.id)
      }
      const values = [instant('débit', '2025-12-31T20:00Z', '1'), instant('débit', '2026-01-01T10:00Z', '2')]
      if (index < 7) values.push(instant('débit', '2026-01-01T20:00Z', '3'))
      chunkIds.push((await createChunk(client, fixture, {preleveurUserId: owner.id, metadata: native, values})).id)
      if (index === 0) await createChunk(client, fixture, {status: 'REJECTED', metadata: native, values})
      if (index === 20) await createChunk(client, fixture, {preleveurUserId: collector.id, metadata: native, values})
    }
    await refreshChunkValueSummaries(chunkIds, {client})
    const query = {metricTypeCode: 'débit', pointFlowType: 'PRELEVEMENT', spatialOperator: 'sum',
      temporalOperator: 'mean', aggregationFrequency: '1 month', startDate: '2026-01-01', endDate: '2026-01-02'}
    const args = {...query, pointIds, preleveurId: owner.id, user: owner, client}
    // Day 1: 21 points × 1.5. Day 2: 7 points × 3. Both count once.
    for (const [temporalOperator, value] of [['mean', 26.25], ['min', 21], ['max', 42]]) {
      const result = await getDailyChartAggregation({...args, temporalOperator})
      t.is(result.seriesCount, 21)
      t.deepEqual(await getAggregatedValuesFromSql({...args, chunkIds, temporalOperator}), result.values)
      t.deepEqual(result.values, [{date: '2026-01', value}])
    }
    await withHandlerTransaction(client, async () => {
      const read = async (user, filters) => {
        let response
        await getAggregatedSeriesHandler({query: {...query, ...filters}, user}, {send(body) { response = body }})
        return response
      }
      const detailed = await read(owner, {preleveurId: owner.id})
      const chart = await read(owner, {preleveurId: owner.id, view: 'chart'})
      const {points, ...metadata} = detailed.metadata
      t.is(points.length, 21)
      t.deepEqual(chart.metadata, metadata)
      t.deepEqual(chart.values, detailed.values)
      t.deepEqual(chart.values, [{date: '2026-01', value: 26.25}])
      const filters = {collecteurId: collector.id, view: 'chart'}
      t.is((await read(collector, filters)).values[0].value, 6.75)
      await client.declarantCollecteurExploitation.deleteMany({where: {collecteurUserId: collector.id, exploitationId: delegated[0]}})
      t.is((await read(collector, filters)).values[0].value, 4.5)
    })
    await client.chunkValue.updateMany({where: {chunkId: chunkIds[0]}, data: {unit: 'm³/h'}})
    t.is(await getDailyChartAggregation(args), null)
    await refreshChunkValueSummaries([chunkIds[0]], {client})
    t.is(await getDailyChartAggregation(args), null)
  })
})

integration('synthèses journalières : une part METER visible exige le brut, une part étrangère reste exclue', async t => {
  await rollbackFixtures(async client => {
    const fixture = await createFixture(client)
    const owner = await client.user.create({data: {role: 'DECLARANT',
      declarant: {create: {declarantRole: 'PRELEVEUR', preleveurType: 'IRRIGANT'}}}})
    const values = [{periodStart: '2026-03-01Z', periodEnd: '2026-03-02Z', frequency: '1 day', value: '10'}]
    const ordinary = await createChunk(client, fixture, {values})
    const meter = await createChunk(client, fixture, {strategy: 'METER', preleveurUserId: owner.id, values})
    await refreshChunkValueSummaries([ordinary.id, meter.id], {client})
    const options = {client, pointIds: [fixture.point.id], metricTypeCode: 'volume',
      aggregationFrequency: '1 day', spatialOperator: 'sum', temporalOperator: 'sum'}
    t.is(await getDailyChartAggregation({...options, user: owner}), null)
    t.is(await getDailyChartAggregation({...options, user: {role: 'ADMIN'}}), null)
    const beneficiary = await client.user.create({data: {role: 'DECLARANT',
      declarant: {create: {declarantRole: 'PRELEVEUR', preleveurType: 'IRRIGANT'}}}})
    await client.declarantPointPrelevement.create({data: {declarantUserId: beneficiary.id,
      pointPrelevementId: fixture.point.id, usageId: fixture.usage.id}})
    const other = await getDailyChartAggregation({...options, user: beneficiary})
    t.deepEqual(other.values, [{date: '2026-03-01', value: 10}])
    t.is(other.seriesCount, 1)
  })
})

integration('fiche déclarant : prorata des jours du cumul réunionnais à cheval sur deux années, affichage seul', async t => {
  await rollbackFixtures(async client => {
    const owner = await client.user.create({data: {role: 'DECLARANT',
      declarant: {create: {declarantRole: 'PRELEVEUR', preleveurType: 'IRRIGANT'}}}})
    const fixture = await createFixture(client)
    await client.declarantPointPrelevement.create({data: {declarantUserId: owner.id,
      pointPrelevementId: fixture.point.id, usageId: fixture.usage.id}})
    const metadata = {...native, valueType: 'cumulative'}
    const monthly = {periodStart: '2023-12-30T20:00Z', periodEnd: '2024-01-30T20:00Z', value: '310'}
    const source = await createChunk(client, fixture, {preleveurUserId: owner.id, metadata, values: [monthly]})
    await createChunk(client, fixture, {preleveurUserId: owner.id, metadata, status: 'REJECTED', values: [monthly]})
    await createChunk(client, fixture, {preleveurUserId: owner.id, metadata, values: [
      {periodStart: '2023-12-31T20:00Z', periodEnd: '2024-01-01T20:00Z', frequency: '1 day', value: '5'}
    ]})
    await withHandlerTransaction(client, async () => {
      const read = async overrides => {
        let response
        const query = {preleveurId: owner.id, metricTypeCode: 'volume', pointFlowType: 'PRELEVEMENT',
          temporalOperator: 'sum', aggregationFrequency: '1 week', startDate: '2023-12-31', endDate: '2024-01-30',
          view: 'chart', ...overrides}
        await getAggregatedSeriesHandler({query, user: owner}, {send(body) { response = body }})
        return response
      }
      const chart = await read()
      t.deepEqual(chart.values, [
        {date: '2023-W52', value: 10}, {date: '2024-W01', value: 75}, {date: '2024-W02', value: 70},
        {date: '2024-W03', value: 70}, {date: '2024-W04', value: 70}, {date: '2024-W05', value: 20}
      ])
      t.deepEqual(chart.metadata.distribution, {applied: true, method: 'uniform-over-period', purpose: 'display'})
      t.false(Object.hasOwn(chart.metadata, 'warning'))
      t.deepEqual((await read({aggregationFrequency: '1 year'})).values, [{date: '2023', value: 10}, {date: '2024', value: 305}])
      t.deepEqual((await read({aggregationFrequency: '1 year', startDate: '2024-01-02', endDate: '2024-01-08'})).values,
        [{date: '2024', value: 70}])
      t.is((await t.throwsAsync(read({view: undefined}))).status, 400)
      t.is((await t.throwsAsync(read({preleveurId: undefined, pointIds: fixture.point.id}))).status, 400)
    })
    const original = await client.chunkValue.findFirst({where: {chunkId: source.id}})
    t.is(Number(original.value), 310)
    t.deepEqual(original.periodStart, new Date(monthly.periodStart))
    t.deepEqual(original.periodEnd, new Date(monthly.periodEnd))
  })
})

integration('le handler collecteur conserve les volumes hebdomadaires dans la vue graphique', async t => {
  await rollbackFixtures(async client => {
    const fixture = await createFixture(client)
    const admin = await client.user.create({data: {role: 'ADMIN'}})
    const owner = await client.user.create({data: {
      role: 'DECLARANT', declarant: {create: {declarantRole: 'PRELEVEUR', preleveurType: 'IRRIGANT'}}
    }})
    const collector = await client.user.create({data: {
      role: 'DECLARANT', declarant: {create: {declarantRole: 'COLLECTEUR'}}
    }})
    const exploitation = await client.declarantPointPrelevement.create({data: {
      declarantUserId: owner.id, pointPrelevementId: fixture.point.id, usageId: fixture.usage.id
    }})
    await client.declarantCollecteurExploitation.create({data: {
      collecteurUserId: collector.id, exploitationId: exploitation.id
    }})
    await createChunk(client, fixture, {preleveurUserId: owner.id, values: [{
      frequency: '1 year', periodStart: '2026-01-01T00:00:00Z', periodEnd: '2027-01-01T00:00:00Z', value: '3650'
    }]})

    await withHandlerTransaction(client, async () => {
      const query = {
        collecteurId: collector.id, metricTypeCode: 'volume', pointFlowType: 'PRELEVEMENT',
        temporalOperator: 'sum', aggregationFrequency: '1 week', startDate: '2026-01-01', endDate: '2026-09-28'
      }
      let detailed
      await getAggregatedSeriesHandler({user: admin, query}, {send(body) { detailed = body }})
      let chart
      await getAggregatedSeriesHandler({user: admin, query: {...query, view: 'chart'}}, {send(body) { chart = body }})

      t.deepEqual(chart.values, detailed.values)
      const {points, ...metadata} = detailed.metadata
      t.deepEqual(chart.metadata, metadata)
      t.deepEqual(points, [{id: fixture.point.id, name: fixture.point.name}])
      t.false(Object.hasOwn(chart, 'exactPeriods'))
      t.like(chart.metadata, {seriesCount: 1, valuesCount: 40, minDate: '2026-W01', maxDate: '2026-W40'})
      t.deepEqual(chart.values[0], {date: '2026-W01', value: 40})
      t.deepEqual(chart.values.at(-1), {date: '2026-W40', value: 10})
      t.is(chart.values.reduce((total, row) => total + row.value, 0), 2710)
    })
  })
})

integration('la présence de périodes METER supporte plusieurs lots de paramètres Prisma', async t => {
  await rollbackFixtures(async client => {
    const fixture = await createFixture(client)
    const prefix = randomUUID().slice(0, 24)
    // Prisma batches large IN filters. Keep one real match at each sorted end
    // so both batches find a row; the remaining IDs require no database writes.
    const chunkIds = Array.from({length: 32770}, (_, index) => `${prefix}${index.toString(16).padStart(12, '0')}`)
    for (const id of [chunkIds[0], chunkIds.at(-1)]) {
      await createChunk(client, fixture, {id, strategy: 'METER', values: [{
        periodStart: '2026-01-01T00:00:00Z', periodEnd: '2026-01-02T00:00:00Z', value: '10'
      }]})
    }
    const options = {
      metricTypeCode: 'volume', user: {role: 'ADMIN'}, pointIds: [fixture.point.id],
      startDate: '2026-01-01', endDate: '2026-09-28'
    }
    const matchingIds = [chunkIds[0], chunkIds.at(-1)]
    t.false(await hasExactMeterPeriods({...options, chunkIds: []}, {client}))
    t.true(await hasExactMeterPeriods({...options, chunkIds: [chunkIds[0]]}, {client}))
    t.true(await hasExactMeterPeriods({...options, chunkIds}, {client}))
    t.true(await hasExactMeterPeriods({...options, chunkIds: chunkIds.slice(1)}, {client}))
    t.false(await hasExactMeterPeriods({...options, chunkIds: chunkIds.slice(1, -1)}, {client}))
    t.false(await hasExactMeterPeriods({...options, chunkIds, user: {role: 'DECLARANT', id: randomUUID()}}, {client}))
    t.false(await hasExactMeterPeriods({...options, chunkIds: matchingIds,
      user: {role: 'INSTRUCTOR'}, pointIds: [randomUUID()]}, {client}))
    t.false(await hasExactMeterPeriods({...options, chunkIds: matchingIds,
      startDate: '2026-09-01', endDate: '2026-09-28'}, {client}))
  })
})

integration('les buckets directs conservent le calcul journalier pour toutes les mailles et fenêtres', async t => {
  await rollbackFixtures(async client => {
    const fixture = await createFixture(client)
    const cases = [
      ['GENERIC', '2020-01-01T00:00:00Z', '2027-01-01T00:00:00Z', '123456.7891'],
      ['GENERIC', '2024-02-28T12:00:00Z', '2024-03-02T06:00:00Z', '11'],
      ['GENERIC', '2025-12-28T23:59:30Z', '2026-01-05T00:00:30Z', '7'],
      ['METER', '2026-08-31T21:59:30Z', '2026-08-31T22:00:30Z', '10'],
      ['METER', '2025-12-31T22:59:30Z', '2025-12-31T23:00:30Z', '10'],
      ['METER', '2026-03-28T23:00:00Z', '2026-04-01T22:00:00Z', '95'],
      ['METER', '2026-10-24T22:00:00Z', '2026-10-26T23:00:00Z', '49'],
      ['METER', '2026-10-25T00:45:00Z', '2026-10-25T01:15:00Z', '3'],
      ['METER', '2026-08-31T21:59:59Z', '2026-08-31T22:00:01Z', '0.0002'],
      ['METER', '2026-08-31T21:59:30Z', '2026-08-31T22:00:00Z', '0']
    ]
    const chunks = []
    for (const [strategy, periodStart, periodEnd, value] of cases) {
      chunks.push(await createChunk(client, fixture, {strategy, values: [{periodStart, periodEnd, value}]}))
    }
    const windows = [
      {},
      {startDate: '2026-03-29', endDate: '2026-03-29'},
      {startDate: '2024-02-29', endDate: '2026-10-25'},
      {startDate: '2026-09-01'},
      {endDate: '2025-12-31'}
    ]
    for (const aggregationFrequency of ['1 day', '1 week', '1 month', '1 quarter', '1 year']) {
      for (const window of windows) {
        const options = {chunkIds: chunks.map(chunk => chunk.id), metricTypeCode: 'volume', aggregationFrequency,
          temporalOperator: 'sum', ...window, client}
        // The neutral spatial operator exercises the retained daily sum path.
        const reference = await getAggregatedValuesFromSql(options)
        const actual = await getAggregatedValuesFromSql({...options, spatialOperator: 'sum'})
        assertEquivalentValues(t, actual, reference, `${aggregationFrequency} ${JSON.stringify(window)}`)
      }
    }
    const exactMonth = await getAggregatedValuesFromSql({chunkIds: [chunks[3].id], metricTypeCode: 'volume',
      aggregationFrequency: '1 month', temporalOperator: 'sum', spatialOperator: 'sum', client})
    t.deepEqual(exactMonth, [{date: '2026-08', value: 5}, {date: '2026-09', value: 5}])
    const partialDay = await getAggregatedValuesFromSql({chunkIds: [chunks[5].id], metricTypeCode: 'volume',
      aggregationFrequency: '1 year', temporalOperator: 'sum', spatialOperator: 'sum',
      startDate: '2026-03-29', endDate: '2026-03-29', client})
    t.deepEqual(partialDay, [{date: '2026', value: 23}])
  })
})

integration('le scope minimal conserve comptes de séries, bénéficiaires METER et fallback historique', async t => {
  await rollbackFixtures(async client => {
    const fixture = await createFixture(client)
    const owner = await client.user.create({data: {role: 'DECLARANT', declarant: {create: {declarantRole: 'PRELEVEUR', preleveurType: 'IRRIGANT'}}}})
    const other = await client.user.create({data: {role: 'DECLARANT', declarant: {create: {declarantRole: 'PRELEVEUR', preleveurType: 'IRRIGANT'}}}})
    await client.declarantPointPrelevement.create({data: {declarantUserId: owner.id, pointPrelevementId: fixture.point.id,
      usageId: fixture.usage.id, status: 'EN_ACTIVITE', endDate: new Date('2026-01-01Z')}})
    const value = {periodStart: '2026-03-01Z', periodEnd: '2026-04-01Z', value: '10'}
    const own = await createChunk(client, fixture, {strategy: 'METER', preleveurUserId: owner.id, values: [value]})
    const foreign = await createChunk(client, fixture, {strategy: 'METER', preleveurUserId: other.id, values: [value]})
    const legacy = await createChunk(client, fixture, {values: [value, {...value, metricTypeCode: 'volume prélevé', unit: null, frequency: '1 day'}]})
    await createChunk(client, fixture, {status: 'REJECTED', values: [value]})
    for (const filter of [{user: {role: 'ADMIN'}}, {user: owner, preleveurId: owner.id}, {user: other}, {user: {role: 'INSTRUCTOR'}}]) {
      const options = {pointIds: [fixture.point.id], parameter: 'volume', startDate: '2026-03-15', endDate: '2026-03-20',
        includeOverlappingPeriods: true, ...filter}
      const detailed = await listSeries(options, {client})
      const compact = await getAggregationSeriesScope(options, {client})
      t.is(compact.seriesCount, detailed.length)
      t.deepEqual([...compact.chunkIds].sort(), [...new Set(detailed.map(series => series.computed.chunkId))].sort())
      if (filter.preleveurId) {
        t.deepEqual([...compact.chunkIds].sort(), [own.id, legacy.id].sort())
        t.false(compact.chunkIds.includes(foreign.id))
        t.is(compact.seriesCount, 3)
      }
    }
  })
})
