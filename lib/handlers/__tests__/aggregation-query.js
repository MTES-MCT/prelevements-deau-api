import test from 'ava'
import {prisma} from '../../../db/prisma.js'
import {buildAuthorizedCumulativeAggregationQuery, getAuthorizedCumulativeAggregation, getDailyChartAggregation} from '../series-aggregation.js'

const collectorId = '11111111-1111-4111-8111-111111111111'
const pointId = '22222222-2222-4222-8222-222222222222'
const options = {pointIds: [pointId], collecteurId: collectorId, user: {role: 'ADMIN'},
  metricTypeCode: 'volume', aggregationFrequency: '1 week', startDate: '2026-01-01', endDate: '2026-01-31'}

test('les bornes constantes filtrent les valeurs sans remplacer les limites exactes Réunion, Paris ou UTC', t => {
  const query = buildAuthorizedCumulativeAggregationQuery(options)
  const sql = query.sql
  const selectedStart = sql.indexOf('selected_values AS MATERIALIZED')
  const selectedSql = sql.slice(selectedStart, sql.indexOf('selected_chunks AS'))
  t.regex(selectedSql, /cv\."periodEnd" > LEAST/)
  t.regex(selectedSql, /cv\."periodStart" < GREATEST/)
  t.regex(selectedSql, /cv\."periodEnd" > \(CASE WHEN c\.metadata->>'nativeTemporal' = 'true'/)
  t.regex(selectedSql, /cv\."periodStart" < \(CASE WHEN c\.metadata->>'nativeTemporal' = 'true'/)
  t.regex(selectedSql, /WHEN c\."calculationStrategy" = 'METER'/)
  t.regex(selectedSql, /AT TIME ZONE 'Indian\/Reunion'/)
  t.regex(selectedSql, /AT TIME ZONE 'Europe\/Paris'/)
  t.regex(selectedSql, /cv\."metricTypeCode" IN/)
  t.regex(selectedSql, /c\."pointPrelevementId" IN/)
  t.regex(selectedSql, /aggregation_collector_chunks_0/)
  for (const value of [collectorId, pointId, options.startDate, options.endDate]) {
    t.false(sql.includes(value))
    t.true(query.values.includes(value))
  }
})

test('le périmètre vide retourne zéro sans requête et reste fermé dans la requête SQL', async t => {
  const actual = await getAuthorizedCumulativeAggregation({...options, pointIds: [], client: {
    async $queryRaw() {t.fail('Une requête ne doit pas être lancée sans périmètre')}
  }})
  t.deepEqual(actual, {seriesCount: 0, exactVolumesEstimated: false, values: []})
  t.regex(buildAuthorizedCumulativeAggregationQuery({...options, pointIds: []}).sql, /AND false/)
})

test('les séries administrateur sans filtre collecteur gardent un SQL valide sans CTE de délégation', t => {
  const sql = buildAuthorizedCumulativeAggregationQuery({...options, collecteurId: undefined}).sql
  t.notRegex(sql, /aggregation_collector_chunks_/)
  t.regex(sql, /selected_values AS MATERIALIZED/)
  t.regex(sql, /"valueKind" = 'COMPUTED'/)
  t.regex(sql, /"chunkId", "metricTypeCode", unit, frequency FROM selected_values GROUP BY 1, 2, 3, 4/)
})

test('un point cible ses valeurs par chunk, le périmètre territorial reste libre de choisir sa jointure', t => {
  const single = buildAuthorizedCumulativeAggregationQuery(options).sql
  t.regex(single, /CROSS JOIN LATERAL \(\s*SELECT cv\."chunkId"[\s\S]+WHERE cv\."chunkId" = c.id[\s\S]+OFFSET 0/)
  const pointIds = Array.from({length: 100}, (_, index) => pointId.slice(0, -3) + String(index).padStart(3, '0'))
  const many = buildAuthorizedCumulativeAggregationQuery({...options, pointIds}).sql
  t.regex(many, /JOIN "ChunkValue" cv ON cv\."chunkId" = c.id\s+WHERE/)
})

test.serial('les cumuls par point désactivent le JIT localement sans changer les requêtes territoriales', async t => {
  const original = {$transaction: prisma.$transaction, $executeRaw: prisma.$executeRaw, $queryRaw: prisma.$queryRaw}
  t.teardown(() => Object.assign(prisma, original))
  const rows = [{seriesCount: 1, exactVolumesEstimated: false, values: [{date: '2026-W01', value: 30}]}]
  let transactions = 0
  prisma.$executeRaw = ([setting]) => setting
  prisma.$queryRaw = query => {
    t.regex(query.sql, /selected_values AS MATERIALIZED/)
    return rows
  }
  prisma.$transaction = async ([setting, result]) => {
    transactions++
    t.is(setting, 'SET LOCAL jit = off')
    return [0, result]
  }
  t.deepEqual((await getAuthorizedCumulativeAggregation(options)).values, rows[0].values)
  t.is(transactions, 1)
  const pointIds = Array.from({length: 9}, (_, index) => pointId.slice(0, -1) + index)
  t.deepEqual((await getAuthorizedCumulativeAggregation({...options, pointIds})).values, rows[0].values)
  t.is(transactions, 1)
})

test('les volumes journaliers restent limités au point unique avec les permissions du collecteur', async t => {
  const queries = []
  const client = {async $queryRaw(query) {
    queries.push(query)
    return [{ok: false}]
  }}
  const args = {...options, temporalOperator: 'sum', spatialOperator: 'sum', client}
  t.is(await getDailyChartAggregation({...args, pointIds: []}), null)
  t.is(await getDailyChartAggregation({...args, pointIds: [pointId, collectorId]}), null)
  t.is(queries.length, 0)
  t.is(await getDailyChartAggregation(args), null)
  t.is(queries.length, 1)
  t.regex(queries[0].sql, /aggregation_collector_chunks_0/)
  t.regex(queries[0].sql, /source.status = 'COMPLETED'/)
  t.regex(queries[0].sql, /s.valid AND s\."formatVersion"/)
  t.regex(queries[0].sql, /total numeric/)
  t.true(queries[0].values.includes(pointId))
  t.true(queries[0].values.includes(collectorId))
})

test('plusieurs points : les débits et niveaux des fiches déclarant et collecteur utilisent les jours', async t => {
  const queries = []
  const client = {async $queryRaw(query) {
    queries.push(query)
    return [{ok: true, units: ['L/s'], values: [], seriesCount: 0}]
  }}
  const pointIds = Array.from({length: 21}, (_, index) => pointId.slice(0, -2) + String(index).padStart(2, '0'))
  const args = {...options, pointIds, metricTypeCode: 'débit', temporalOperator: 'mean', spatialOperator: 'sum', client}
  t.is(await getDailyChartAggregation({...args, collecteurId: undefined}), null)
  t.is(await getDailyChartAggregation({...args, metricTypeCode: 'index', spatialOperator: null}), null)
  t.is(await getDailyChartAggregation({...args, metricTypeCode: 'température', spatialOperator: null}), null)
  t.is(await getDailyChartAggregation({...args, spatialOperator: 'mean'}), null)
  t.is(await getDailyChartAggregation({...args, temporalOperator: 'sum'}), null)
  t.is(queries.length, 0)
  for (const [metricTypeCode, temporalOperator] of [['débit', 'mean'], ['débit réservé', 'min'], ['débit restitué', 'max']]) {
    // eslint-disable-next-line no-await-in-loop
    const result = await getDailyChartAggregation({...args, metricTypeCode, temporalOperator})
    t.is(result.seriesCount, 0)
  }
  t.is(queries.length, 3)
  t.regex(queries[0].sql, /aggregation_collector_chunks_0/)
  t.regex(queries[0].sql, /sum\(total\) \/ sum\(n\)/)
  t.regex(queries[1].sql, /min\(lo\)/)
  t.regex(queries[2].sql, /max\(hi\)/)
  t.regex(queries[0].sql, /avg\(daily_flow\)/)
  t.regex(queries[1].sql, /min\(daily_flow\)/)
  t.regex(queries[2].sql, /max\(daily_flow\)/)
  for (const query of queries) {
    t.regex(query.sql, /sum\(series_flow\) AS daily_flow/)
    t.notRegex(query.sql, /FROM "ChunkValue"/)
  }
  t.true(pointIds.every(id => queries[0].values.includes(id)))
  await getDailyChartAggregation({...args, collecteurId: undefined, preleveurId: collectorId})
  t.regex(queries[3].sql, /"DeclarantPointPrelevement"/)
  t.true(queries[3].values.includes(collectorId))
  await getDailyChartAggregation({...args, metricTypeCode: 'niveau piézométrique', spatialOperator: null})
  t.regex(queries[4].sql, /GROUP BY "pointId", day HAVING bool_or\(duplicate\)/)
  t.notRegex(queries[4].sql, /series_flow|FROM "ChunkValue"/)
})
