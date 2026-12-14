import process from 'node:process'
import {randomUUID} from 'node:crypto'
import {stat} from 'node:fs/promises'
import path from 'node:path'
import test from 'ava'
import ExcelJS from 'exceljs'
import {prisma, pgPool} from '../../../db/prisma.js'
import {LEGACY_ZONE_ADMIN_PERMISSIONS} from '../../constants/zone-permissions.js'
import {requireDisposableDatabase} from '../../util/test-helpers/disposable-database.js'
import {buildAgencyYearsQuery} from '../agency-export-years.js'
import {
  createDataExport, deleteDataExport, getDataExportDownloadUrl, getDataExportForUser, getDataExportOptions,
  listDataExports, normalizeExportFilters, processDataExport, queryExportRows, rowToExportObject
} from '../data-exports.js'

const integration = process.env.METER_INTEGRATION_TESTS === '1' ? test.serial : test.skip
const logger = {log() {}}
test.before(() => { if (process.env.METER_INTEGRATION_TESTS === '1') requireDisposableDatabase() })
test.after.always(async () => { await prisma.$disconnect(); await pgPool.end() })

async function withFixture(operation) {
  const ids = Object.fromEntries(['admin', 'owner', 'point', 'usage', 'zone', 'source', 'export'].map(key => [key, randomUUID()]))
  try {
    await prisma.user.create({data: {id: ids.admin, role: 'ADMIN'}})
    await prisma.user.create({data: {id: ids.owner, role: 'DECLARANT', declarant: {create: {preleveurType: 'IRRIGANT'}}}})
    await prisma.sandreWaterUse.create({data: {id: ids.usage, code: ids.usage.slice(0, 8), label: 'Usage synthétique export', kind: 'USAGE'}})
    await prisma.pointPrelevement.create({data: {id: ids.point, name: `Point synthétique export ${ids.point}`, flowType: 'PRELEVEMENT', waterBodyType: 'SUPERFICIELLE'}})
    await prisma.$executeRaw`INSERT INTO "Zone" (id,code,type,name,coordinates,"createdAt","updatedAt")
      VALUES (${ids.zone}::uuid, ${ids.zone}, 'SAGE', 'Zone synthétique export',
        ST_Multi(ST_GeomFromText('POLYGON((0 0,0 1,1 1,1 0,0 0))',4326)), CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`
    await prisma.pointPrelevementZone.create({data: {pointPrelevementId: ids.point, zoneId: ids.zone}})
    await prisma.source.create({data: {id: ids.source, type: 'API', status: 'COMPLETED', chunks: {create: {
      pointPrelevementId: ids.point, preleveurUserId: ids.owner, usageId: ids.usage, instructionStatus: 'VALIDATED',
      minDate: new Date('2026-09-27Z'), maxDate: new Date('2026-09-29Z'), metadata: {nativeTemporal: true, valueType: 'cumulative'},
      chunkValues: {create: [0, 1].map(index => ({metricTypeCode: 'volume', frequency: '1 day', unit: 'm³',
        valueKind: 'DECLARED', value: index ? '7.75' : '12.5000000000000001',
        periodStart: new Date(`2026-09-${27 + index}T20:00:00Z`), periodEnd: new Date(`2026-09-${28 + index}T20:00:00Z`)}))}
    }}}})
    await prisma.dataExport.create({data: {id: ids.export, requestedByUserId: ids.admin, requestedByRole: 'ADMIN',
      status: 'PROCESSING', startedAt: new Date('2026-01-01Z'),
      filters: normalizeExportFilters({startDate: '2026-09-28', endDate: '2026-09-29', zoneIds: [ids.zone]})}})
    await operation(ids)
  } finally {
    await prisma.dataExport.deleteMany({where: {id: ids.export}})
    await prisma.source.deleteMany({where: {id: ids.source}})
    await prisma.pointPrelevement.deleteMany({where: {id: ids.point}})
    await prisma.zone.deleteMany({where: {id: ids.zone}})
    await prisma.sandreWaterUse.deleteMany({where: {id: ids.usage}})
    await prisma.user.deleteMany({where: {id: {in: [ids.admin, ids.owner]}}})
  }
}

function storageFixture(upload = async () => {}) {
  const state = {uploads: [], deleted: []}
  const storage = {
    async uploadObject(key, input, options) {
      const chunks = []
      for await (const chunk of input) chunks.push(chunk)
      state.uploads.push({key, options, filename: input.path, bytes: Buffer.concat(chunks),
        mode: (await stat(input.path)).mode & 0o777, directoryMode: (await stat(path.dirname(input.path))).mode & 0o777})
      await upload(state)
    },
    async deleteObject(key) { state.deleted.push(key) }
  }
  return {state, storageClientFactory: () => storage}
}

integration('un export PROCESSING orphelin reprend, garde les valeurs exactes et devient idempotent', async t => {
  await withFixture(async ids => {
    const fixture = storageFixture()
    const result = await processDataExport(ids.export, logger, fixture)
    t.is(result.status, 'COMPLETED')
    t.is(result.rowCount, 2)
    const [upload] = fixture.state.uploads
    t.is(upload.mode, 0o600)
    t.is(upload.directoryMode, 0o700)
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.load(upload.bytes)
    const sheet = workbook.getWorksheet('Données'), headers = sheet.getRow(1).values
    t.is(sheet.rowCount, 3)
    t.is(sheet.getRow(2).getCell(headers.indexOf('Valeur')).value, '12.5000000000000001')
    t.is(sheet.getRow(3).getCell(headers.indexOf('Valeur')).value, '7.75')
    t.is(sheet.getRow(2).getCell(headers.indexOf('DateHeure de début de période')).value, '2026-09-28 00:00:00.000')
    t.is(sheet.getRow(3).getCell(headers.indexOf('DateHeure de fin de période')).value, '2026-09-30 00:00:00.000')
    await t.throwsAsync(stat(path.dirname(upload.filename)), {code: 'ENOENT'})
    t.is((await processDataExport(ids.export, logger, fixture)).status, 'COMPLETED')
    t.is(fixture.state.uploads.length, 1)
    t.deepEqual(fixture.state.deleted, [])
  })
})

integration('le verrou reste détenu pendant S3 et un second worker ne termine pas le job actif', async t => {
  await withFixture(async ids => {
    let releaseUpload
    const blocked = new Promise(resolve => { releaseUpload = resolve })
    let enteredUpload
    const entered = new Promise(resolve => { enteredUpload = resolve })
    const fixture = storageFixture(async () => { enteredUpload(); await blocked })
    const first = processDataExport(ids.export, logger, fixture)
    try {
      await entered
      const error = await t.throwsAsync(processDataExport(ids.export, logger, fixture))
      t.regex(error.message, /déjà en cours/)
      t.is((await prisma.dataExport.findUniqueOrThrow({where: {id: ids.export}})).status, 'PROCESSING')
    } finally {
      releaseUpload()
      await first
    }
    t.is(fixture.state.uploads.length, 1)
    t.is((await prisma.dataExport.findUniqueOrThrow({where: {id: ids.export}})).status, 'COMPLETED')
  })
})

integration('échec après upload : clé de tentative nettoyée, FAILED puis reprise avec une autre clé', async t => {
  await withFixture(async ids => {
    const fixture = storageFixture()
    let failCompletion = true
    const client = {dataExport: {
      findUnique: args => prisma.dataExport.findUnique(args),
      update: args => prisma.dataExport.update(args),
      updateMany: args => {
        if (args.data.status === 'COMPLETED' && failCompletion) {
          failCompletion = false
          throw new Error('Échec synthétique de publication')
        }
        return prisma.dataExport.updateMany(args)
      }
    }}
    await t.throwsAsync(processDataExport(ids.export, logger, {...fixture, client}), {message: 'Échec synthétique de publication'})
    const failed = await prisma.dataExport.findUniqueOrThrow({where: {id: ids.export}})
    t.is(failed.status, 'FAILED')
    t.deepEqual(fixture.state.deleted, [fixture.state.uploads[0].key])
    await t.throwsAsync(stat(path.dirname(fixture.state.uploads[0].filename)), {code: 'ENOENT'})
    t.is((await processDataExport(ids.export, logger, fixture)).status, 'COMPLETED')
    t.not(fixture.state.uploads[0].key, fixture.state.uploads[1].key)
  })
})

integration('une tentative ayant perdu sa propriété ne publie ni ne nettoie le fichier du successeur', async t => {
  await withFixture(async ids => {
    const successorKey = `exports/${ids.export}/synthetic-successor.xlsx`
    const fixture = storageFixture(async () => {
      await prisma.dataExport.update({where: {id: ids.export}, data: {
        startedAt: new Date('2030-01-01Z'), status: 'COMPLETED', storageKey: successorKey, rowCount: 99
      }})
    })
    const error = await t.throwsAsync(processDataExport(ids.export, logger, fixture))
    t.regex(error.message, /repris par un autre/)
    const row = await prisma.dataExport.findUniqueOrThrow({where: {id: ids.export}})
    t.is(row.status, 'COMPLETED')
    t.is(row.storageKey, successorKey)
    t.is(row.rowCount, 99)
    t.deepEqual(fixture.state.deleted, [fixture.state.uploads[0].key])
    t.false(fixture.state.deleted.includes(successorKey))
  })
})

integration('le curseur traverse plusieurs lots sans perte ni doublon, avec un résumé valide puis invalide', async t => {
  await withFixture(async ids => {
    const chunk = await prisma.chunk.findFirstOrThrow({where: {sourceId: ids.source}})
    await prisma.chunkValue.createMany({data: Array.from({length: 1001}, (_, index) => ({
      chunkId: chunk.id, metricTypeCode: 'volume', unit: 'm³', frequency: 'irregular', valueKind: 'DECLARED',
      value: String(1000 + index), periodStart: new Date('2026-09-28T10:00:00Z'), periodEnd: new Date('2026-09-28T10:01:00Z')
    }))})
    await prisma.$executeRaw`SELECT refresh_chunk_value_summaries(ARRAY[${chunk.id}::uuid])`
    const record = await prisma.dataExport.findUniqueOrThrow({where: {id: ids.export}})
    const options = {user: {role: 'ADMIN'}, filters: normalizeExportFilters(record.filters), allowedZoneIds: [ids.zone]}
    const expected = (await queryExportRows(options)).map(rowToExportObject)
    t.is(expected.length, 1003)
    const fixture = storageFixture()
    t.is((await processDataExport(ids.export, logger, fixture)).rowCount, 1003)
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.load(fixture.state.uploads[0].bytes)
    const sheet = workbook.getWorksheet('Données'), column = sheet.getRow(1).values.indexOf('Valeur')
    t.deepEqual(Array.from({length: 1003}, (_, index) => sheet.getRow(index + 2).getCell(column).value), expected.map(row => row.valeur))
    // An invalid cache must never suppress values; use the indexed fallback.
    await prisma.chunkValueSummary.update({where: {chunkId: chunk.id}, data: {valid: false, groups: []}})
    t.deepEqual((await queryExportRows(options)).map(rowToExportObject), expected)
  })
})

integration('les campagnes Agence respectent les dates locales, les intervalles disjoints et la fin exclusive', async t => {
  await withFixture(async ids => {
    const meter = await prisma.compteur.create({data: {serialNumber: randomUUID()}})
    const chunk = await prisma.chunk.findFirstOrThrow({where: {sourceId: ids.source}})
    const years = async year => (await prisma.$queryRaw(buildAgencyYearsQuery([ids.zone], 2027, year))).map(row => row.year)
    try {
      await prisma.chunk.update({where: {id: chunk.id}, data: {compteurId: meter.id}})
      await prisma.$executeRaw`SELECT refresh_chunk_value_summaries(ARRAY[${chunk.id}::uuid])`
      t.deepEqual(await years(), [2026])
      await prisma.chunkValue.deleteMany({where: {chunkId: chunk.id}})
      await prisma.chunk.update({where: {id: chunk.id}, data: {minDate: new Date('2022-10-31Z'), maxDate: new Date('2024-11-01Z')}})
      const start = new Date('2022-10-31T19:00:00Z')
      const end = new Date('2022-10-31T20:00:00Z')
      const instant = new Date('2024-10-31T20:00:00Z')
      await prisma.chunkValue.createMany({data: [[start, end], [instant, instant]].map(([periodStart, periodEnd]) => ({
        chunkId: chunk.id, metricTypeCode: 'volume', unit: 'm³', frequency: 'irregular',
        valueKind: 'DECLARED', periodStart, periodEnd, value: '1', metadata: {nativeTemporal: true}
      }))})
      t.deepEqual(await years(), [2025, 2022])
      await prisma.$executeRaw`SELECT refresh_chunk_value_summaries(ARRAY[${chunk.id}::uuid])`
      t.deepEqual(await years(), [2025, 2022])
      t.deepEqual(await years(2023), [])
      t.deepEqual(await years(2025), [2025])
      await prisma.chunk.update({where: {id: chunk.id}, data: {metadata: {}}})
      t.deepEqual(await years(), [2024, 2022])
      await prisma.chunk.update({where: {id: chunk.id}, data: {instructionStatus: 'REJECTED'}})
      t.deepEqual(await years(), [])
    } finally {
      await prisma.chunk.deleteMany({where: {id: chunk.id}})
      await prisma.compteur.delete({where: {id: meter.id}})
    }
  })
})

integration('l’export Agence fige ses zones et vérifie le droit dédié au traitement et au téléchargement', async t => {
  await withFixture(async ids => {
    const user = await prisma.user.create({data: {role: 'INSTRUCTOR', instructor: {create: {}}}})
    try {
      const right = await prisma.instructorZone.create({data: {
        zoneId: ids.zone, instructorUserId: user.id, startDate: new Date('2020-01-01Z'),
        permissions: {create: {permission: 'export.volumes'}}
      }})
      const optionsBefore = await getDataExportOptions(user)
      t.deepEqual(optionsBefore.agency.zones, [])
      t.deepEqual(optionsBefore.agency.years, [])
      const filters = {kind: 'agence-eau', year: 2025, zoneIds: []}
      t.is((await t.throwsAsync(createDataExport({user, filters}))).status, 403)
      const generic = await createDataExport({user, filters: {startDate: '2025-01-01', endDate: '2025-12-31'}})
      await prisma.instructorZonePermission.updateMany({where: {instructorZoneId: right.id}, data: {permission: 'export.agence-eau'}})
      const empty = await getDataExportOptions(user)
      t.deepEqual(empty.agency.years, [])
      t.is(empty.agency.defaultYear, null)
      await prisma.annualAgencyReference.createMany({data: [2022, 2025].map(year => ({
        zoneId: ids.zone, year, debtorNumber: 'test', dossierNumber: 'test', countingCode: 'test',
        pointCode: 'test', serialNumber: 'test', meterType: 'volumetric', flatRate: false
      }))})
      const optionsAfter = await getDataExportOptions(user)
      t.deepEqual(optionsAfter.zones, [])
      t.deepEqual(optionsAfter.agency.zones.map(zone => zone.id), [ids.zone])
      t.deepEqual(optionsAfter.agency.years, [2025, 2022])
      t.is(optionsAfter.agency.defaultYear, 2025)
      t.deepEqual(optionsAfter.agency.yearsByZone, {[ids.zone]: [2025, 2022]})
      t.is((await t.throwsAsync(createDataExport({user, filters: {...filters, year: 2024}}))).status, 400)
      t.is((await t.throwsAsync(createDataExport({user, filters: {...filters, zoneIds: [randomUUID()]}}))).status, 403)
      t.is((await t.throwsAsync(createDataExport({user, filters: generic.filters}))).status, 403)
      t.is(await getDataExportForUser(user, generic.id), null)
      const agency = await createDataExport({user, filters})
      t.deepEqual(agency.filters, {...filters, zoneIds: [ids.zone]})
      t.deepEqual((await listDataExports(user)).map(item => item.id), [agency.id])
      const fixture = storageFixture()
      const generated = await processDataExport(agency.id, logger, fixture)
      t.is(generated.status, 'COMPLETED')
      t.is(generated.fileName, 'export-agence-eau-2025.xlsx')
      const workbook = new ExcelJS.Workbook()
      await workbook.xlsx.load(fixture.state.uploads[0].bytes)
      t.deepEqual(workbook.worksheets.map(sheet => sheet.name), ['Préleveurs', 'Compteurs', 'Points de prélèvement', 'Répartitions', 'Lexique'])
      t.is(workbook.getWorksheet('Répartitions').rowCount, 1)
      const pending = await createDataExport({user, filters: {...filters, onlyWithAgencyPointId: true}})
      t.deepEqual(pending.filters, {...agency.filters, onlyWithAgencyPointId: true})
      t.true((await listDataExports(user)).find(item => item.id === pending.id).filters.onlyWithAgencyPointId)
      await prisma.instructorZonePermission.updateMany({where: {instructorZoneId: right.id}, data: {permission: 'export.volumes'}})
      t.deepEqual((await listDataExports(user)).map(item => item.id), [generic.id])
      t.is(await getDataExportForUser(user, agency.id), null)
      t.is(await deleteDataExport(user, agency.id), null)
      t.is((await t.throwsAsync(processDataExport(pending.id, logger, fixture))).status, 403)
      t.is(fixture.state.uploads.length, 1)
      t.is((await t.throwsAsync(getDataExportDownloadUrl(user, agency.id))).status, 403)
    } finally {
      await prisma.user.delete({where: {id: user.id}})
    }
  })
})

integration('un gestionnaire historique doit être habilité dans chaque zone du classeur Agence', async t => {
  await withFixture(async first => withFixture(async second => {
    const user = await prisma.user.create({data: {role: 'INSTRUCTOR', instructor: {create: {}}}})
    try {
      const firstRight = await prisma.instructorZone.create({data: {instructorUserId: user.id, zoneId: first.zone,
        startDate: new Date('2020-01-01Z'), isAdmin: true,
        permissions: {create: LEGACY_ZONE_ADMIN_PERMISSIONS.map(permission => ({permission}))}}})
      const secondRight = await prisma.instructorZone.create({data: {instructorUserId: user.id, zoneId: second.zone,
        startDate: new Date('2020-01-01Z'), permissions: {create: {permission: 'export.agence-eau'}}}})
      await prisma.annualAgencyReference.createMany({data: [[first.zone, 2019], [second.zone, 2020]].map(([zoneId, year]) => ({
        zoneId, year, debtorNumber: 'test', dossierNumber: 'test', countingCode: 'test',
        pointCode: 'test', serialNumber: 'test', meterType: 'volumetric', flatRate: false
      }))})
      const filters = {kind: 'agence-eau', year: 2020, zoneIds: [first.zone, second.zone]}
      t.is((await t.throwsAsync(createDataExport({user, filters}))).status, 403)
      t.deepEqual((await getDataExportOptions(user)).agency.zones.map(zone => zone.id), [second.zone])
      await prisma.instructorZonePermission.create({data: {instructorZoneId: firstRight.id, permission: 'export.agence-eau'}})
      const {agency} = await getDataExportOptions(user)
      t.deepEqual(agency.yearsByZone, {[first.zone]: [2019], [second.zone]: [2020]})
      t.deepEqual(agency.years, [2020, 2019])
      t.is((await t.throwsAsync(createDataExport({user, filters: {...filters, zoneIds: [first.zone]}}))).status, 400)
      const pending = await createDataExport({user, filters})
      const ready = await createDataExport({user, filters})
      await prisma.dataExport.update({where: {id: ready.id}, data: {status: 'COMPLETED', storageKey: 'synthetic-only'}})
      await prisma.instructorZone.update({where: {id: secondRight.id}, data: {endDate: new Date('2020-12-31Z')}})
      t.is((await t.throwsAsync(processDataExport(pending.id, logger, storageFixture()))).status, 403)
      t.is((await t.throwsAsync(getDataExportDownloadUrl(user, ready.id))).status, 403)
      t.deepEqual((await listDataExports(user)).map(item => item.id), [])
      t.deepEqual((await getDataExportOptions(user)).agency.zones.map(zone => zone.id), [first.zone])
    } finally {
      await prisma.user.delete({where: {id: user.id}})
    }
  }))
})
