/* eslint-disable no-await-in-loop -- The same native source is checked under each supported declaration type. */
import process from 'node:process'
import {randomUUID} from 'node:crypto'
import test from 'ava'
import {prisma} from '../../../db/prisma.js'
import {requireDisposableDatabase} from '../../util/test-helpers/disposable-database.js'
import {nativeChartRows, nativeValuesHandler} from '../native-values.js'
import {NATIVE_DECLARATION_TYPES} from '../../constants/native-declaration-types.js'
import {getSourceForAdmin, listSourcesForAdmin} from '../../services/instructor-sources.js'
import {loadSourceChunkValues} from '../../services/source-chunk-values.js'
import {decorateNativeFiles} from '../../services/native-file-descriptions.js'
import {refreshChunkValueSummaries} from '../../services/chunk-value-summaries.js'

const integration = process.env.METER_INTEGRATION_TESTS === '1' ? test.serial : test.skip
test.before(() => { if (process.env.METER_INTEGRATION_TESTS === '1') requireDisposableDatabase() })
test.after.always(async () => {
  await prisma.$disconnect()
  await globalThis.pgPool?.end()
})

async function withSeries(operation) {
  const usage = await prisma.sandreWaterUse.findUniqueOrThrow({where: {code: '0'}})
  const source = await prisma.source.create({
    data: {type: 'API', status: 'COMPLETED', chunks: {create: {
      usageId: usage.id, minDate: new Date('2026-01-01'), maxDate: new Date('2026-01-02'),
      metadata: {nativeTemporal: true}, instructionStatus: 'VALIDATED'
    }}},
    include: {chunks: true}
  })
  try {
    await operation(source.chunks[0].id)
  } finally {
    await prisma.source.delete({where: {id: source.id}})
  }
}

function reading(chunkId, minute, value) {
  const date = new Date(Date.UTC(2026, 0, 1, 0, minute))
  return {chunkId, metricTypeCode: 'débit', unit: 'L/s', frequency: '1 minute', periodStart: date, periodEnd: date, value, metadata: {nativeTemporal: true}}
}

integration('graphique natif court ou vide – dates, zéro, précision et coupure conservés', async t => {
  await withSeries(async chunkId => {
    t.deepEqual(await nativeChartRows(chunkId), [])
    const values = ['1.2', '0', '3.1234567890123456789', '2']
    const data = values.map((value, i) => reading(chunkId, i < 2 ? i : i + 1, value))
    await prisma.chunkValue.createMany({data: [...data].reverse()})
    const rows = await nativeChartRows(chunkId)
    t.deepEqual(rows.map(row => row.periodStart), data.map(row => row.periodStart))
    t.deepEqual(rows.map(row => row.periodEnd), data.map(row => row.periodEnd))
    t.deepEqual(rows.map(row => row.value.toString()), values)
    t.deepEqual(rows.map(row => row.segment), [0, 0, 1, 1])
    t.true(rows.every(row => row.total === values.length))
  })
})

integration('graphique natif long – 1 500 mesures, bornes et extrêmes de chaque tranche, coupure dans une tranche', async t => {
  await withSeries(async chunkId => {
    // Five readings per bucket. The missing minute is inside a bucket, before its unsampled middle reading.
    const data = Array.from({length: 1500}, (_, i) =>
      reading(chunkId, i < 752 ? i : i + 1, ['2', '0', '1.25', '123.456', '1'][i % 5]))
    await prisma.chunkValue.createMany({data})
    const rows = await nativeChartRows(chunkId)
    const expected = data.filter((_, i) => i % 5 !== 2)
    t.is(rows.length, 1200)
    t.true(rows.every(row => row.total === data.length))
    t.deepEqual(rows.map(row => row.periodStart), expected.map(row => row.periodStart))
    t.deepEqual(rows.map(row => row.value.toString()), expected.map(row => row.value))
    t.deepEqual(rows.map(row => row.segment), expected.map(row => Number(row.periodStart >= data[752].periodStart)))
  })
})

integration('les remarques identiques s’arrêtent au dernier relevé commenté, à un changement ou à une coupure', async t => {
  await withSeries(async chunkId => {
    const notes = ['Arrêt', 'Arrêt', null, 'Arrêt', '  ', 'Arrêt', 'Arrêt', 'Arrêt', 'Test', 'Test']
    const data = notes.map((remark, i) => ({...reading(chunkId, i < 7 ? i : i + 1, i), remark}))
    await prisma.chunkValue.createMany({data: [...data].reverse()})
    const rows = await nativeChartRows(chunkId)
    const groups = rows.filter(r => r.remark)
    t.deepEqual(groups.map(r => [r.remark, r.remarkCount]), [['Arrêt', 2], ['Arrêt', 1], ['Arrêt', 2], ['Arrêt', 1], ['Test', 2]])
    t.deepEqual(groups.map(r => r.periodStart), [0, 3, 5, 7, 8].map(i => data[i].periodStart))
    t.deepEqual(groups.map(r => r.remarkEnd), [1, 3, 6, 7, 9].map(i => data[i].periodStart))
    t.deepEqual(groups.map(r => r.segment), [0, 0, 0, 1, 1])
  })
})

integration('échantillonnage : les 100 premiers repères s’ajoutent aux bornes et extrêmes sans doublon', async t => {
  await withSeries(async chunkId => {
    const data = Array.from({length: 1500}, (_, i) => ({
      ...reading(chunkId, i, ['2', '0', '1.25', '123.456', '1'][i % 5]),
      remark: i % 5 === 2 ? 'Maintenance' : null
    }))
    await prisma.chunkValue.createMany({data})
    const rows = await nativeChartRows(chunkId)
    t.is(rows.length, 1300)
    t.is(rows.at(-1).run, 300)
    const expected = data.filter((_, i) => i % 5 !== 2 || i < 500)
    t.deepEqual(rows.map(row => row.periodStart), expected.map(row => row.periodStart))
    t.deepEqual(rows.map(row => row.remark), expected.map(row => row.remark))
  })
})

integration('statistiques du détail Réunion – moyenne pondérée par effectif, résumé chaud puis invalidé', async t => {
  await withSeries(async chunkId => {
    const stats = async () => {
      const chunk = {id: chunkId, metadata: {nativeTemporal: true, parameter: 'débit'}}
      await decorateNativeFiles(prisma, {metadata: {nativeTemporal: true}, chunks: [chunk]}, {type: 'reunion_multi_param'})
      return chunk.nativeStats
    }
    t.is(await stats(), undefined)
    const data = [reading(chunkId, 0, 7), reading(chunkId, 1, 0), reading(chunkId, 2, 15), reading(chunkId, 1440, 4)]
    await prisma.chunkValue.createMany({data: [...data].reverse()})
    const expected = {first: 7, last: 4, min: 0, max: 15, avg: 6.5}
    t.deepEqual(await stats(), expected)
    await refreshChunkValueSummaries([chunkId])
    const summary = await prisma.chunkValueSummary.findUniqueOrThrow({where: {chunkId}})
    t.is(summary.daily.days.length, 2)
    t.deepEqual(await stats(), expected)
    await prisma.chunkValue.create({data: reading(chunkId, 1450, -1)})
    t.deepEqual(await stats(), {first: 7, last: -1, min: -1, max: 15, avg: 5})
  })
})

integration('tous les formats natifs – graphique autorisé et mesure unique précise sur la fiche seulement', async t => {
  const owner = await prisma.user.create({data: {role: 'DECLARANT',
    declarant: {create: {declarantRole: 'PRELEVEUR', preleveurType: 'AUTRE'}}}})
  try {
    const usage = await prisma.sandreWaterUse.findUniqueOrThrow({where: {code: '0'}})
    const metadata = {nativeTemporal: true, parameter: 'volume', unit: 'm³'}
    const periodStart = new Date('2026-08-31T20:00:00.123Z')
    const periodEnd = new Date('2026-09-01T20:00:00.123Z')
    const value = '9007199254740993.12345678901234567890123'
    const remark = 'Remarque conservée'
    const declaration = await prisma.declaration.create({data: {
      code: randomUUID().slice(0, 6), type: 'reunion_multi_param', dataSourceType: 'SPREADSHEET', waterWithdrawalType: 'unknown',
      declarantUserId: owner.id, processingStatus: 'COMPLETED', source: {create: {
        type: 'DECLARATION', metadata: {nativeTemporal: true}, status: 'COMPLETED',
        chunks: {create: {
          usageId: usage.id, flowType: 'PRELEVEMENT', minDate: periodStart, maxDate: periodEnd, metadata,
          instructionStatus: 'VALIDATED', chunkValues: {create: {
            periodStart, periodEnd, value, remark, metadata, frequency: '1 day', metricTypeCode: 'volume', unit: 'm³'
          }}
        }}
      }}
    }, include: {source: {include: {chunks: true}}}})
    const sourceId = declaration.source.id
    const chunkId = declaration.source.chunks[0].id
    const expected = {value, periodStart: periodStart.toISOString(), periodEnd: periodEnd.toISOString(), remark, unit: 'm³'}
    const parameters = [{parameter: 'volume', unit: 'm³', flowType: 'PRELEVEMENT'}]
    for (const type of NATIVE_DECLARATION_TYPES) {
      await prisma.declaration.update({where: {id: declaration.id}, data: {type}})
      const detail = await getSourceForAdmin(sourceId)
      t.deepEqual(detail.chunks[0].singleMeasurement, expected, type)
      t.deepEqual(detail.chunks[0].chunkValues, [], type)
      t.deepEqual(detail.nativeParameters, parameters, type)
      const list = await listSourcesForAdmin({view: 'summary', dossierNumber: declaration.code})
      t.deepEqual(list.items[0].nativeParameters, parameters, type)
      t.false(Object.hasOwn(list.items[0].chunks[0], 'singleMeasurement'), type)
      const user = {id: owner.id, role: 'DECLARANT', declarant: {declarantRole: 'PRELEVEUR'}}
      let response
      await nativeValuesHandler({params: {sourceId, chunkId}, user, query: {view: 'chart'}},
        {json(data) {response = data}}, error => {throw error})
      t.is(response.data.total, 1, type)
      t.is(response.data.data[0].value.toString(), value, type)
      t.is(response.data.data[0].remark, remark, type)
      t.false(Object.hasOwn(response.data.data[0], 'remarkEnd'))
      t.false(Object.hasOwn(response.data.data[0], 'remarkCount'))
      t.false(Object.hasOwn(response.data, 'omittedRemarks'))
      await refreshChunkValueSummaries([chunkId])
    }
    const detailWithoutEmbeddedDeclaration = async () => {
      const source = structuredClone(declaration.source)
      await loadSourceChunkValues([source], {includeLegacyValues: true, declaration})
      return source.chunks[0]
    }
    await prisma.chunkValue.updateMany({where: {chunkId}, data: {value: 0, periodEnd: periodStart, remark: null}})
    t.deepEqual((await detailWithoutEmbeddedDeclaration()).singleMeasurement,
      {periodStart: periodStart.toISOString(), periodEnd: periodStart.toISOString(), value: '0', unit: 'm³'})
    await prisma.chunkValue.create({data: reading(chunkId, 1, 25)})
    t.false(Object.hasOwn(await detailWithoutEmbeddedDeclaration(), 'singleMeasurement'))
  } finally {
    await prisma.user.delete({where: {id: owner.id}})
  }
})
