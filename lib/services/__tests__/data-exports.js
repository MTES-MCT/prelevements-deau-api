import test from 'ava'
import ExcelJS from 'exceljs'
import {Prisma} from '@prisma/client'

import {
  getDataExportGlossary,
  getUsageFilterSql,
  normalizeExportFilters,
  rowToExportObject,
  assertMeterReadingExportAccess,
  meterReadingToExportObject,
  buildXlsxBuffer,
  queryMeterReadingExportRows,
  queryExportRows
} from '../data-exports.js'
import {
  getAccessibleSandreZones,
  getSandreZoneFilterSql,
  toSandreZoneOption
} from '../sandre-alert-zone-query.js'

const FIRST_ZONE_ID = '123e4567-e89b-42d3-a456-426614174000'
const SECOND_ZONE_ID = '123e4567-e89b-42d3-a456-426614174001'

test('le lexique suit les colonnes du fichier Excel et les habilitations de l’agent', async t => {
  const instructor = {role: 'INSTRUCTOR'}
  const admin = getDataExportGlossary({role: 'ADMIN'}, [])
  const annual = admin['agence-eau']
  t.deepEqual(annual.map(section => section.name), ['Tout le classeur', 'Préleveurs', 'Compteurs', 'Points de prélèvement', 'Répartitions'])
  t.deepEqual(getDataExportGlossary(instructor, ['export.agence-eau']), {'agence-eau': annual})
  const volumes = [admin.volumes[0]]
  t.deepEqual(getDataExportGlossary(instructor, ['export.volumes']), {volumes})
  t.deepEqual(getDataExportGlossary(instructor, ['export.volumes', 'export.agence-eau']), {volumes, 'agence-eau': annual})
  t.deepEqual(getDataExportGlossary(instructor, []), {})

  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(await buildXlsxBuffer([], {meterRows: []}))
  t.deepEqual(admin.volumes.map(section => section.name), workbook.worksheets.map(sheet => sheet.name))
  for (const section of admin.volumes) {
    t.deepEqual(section.fields.map(field => field.name), workbook.getWorksheet(section.name).getRow(1).values.slice(1))
    t.true(section.fields.every(field => field.description.trim().length > 0))
  }
})

test('l’export contrôle le nombre natif avant lecture : 100 000 accepté, dépassement refusé, legacy conservé', async t => {
  const queries = []
  let nativeCount = 100_000n
  const rows = [{value: '12', chunkMetadata: null}]
  const client = {$queryRaw: async (...args) => {
    const query = Prisma.sql(...args)
    queries.push(query)
    return query.strings.join(' ').includes('SELECT COUNT(*)') ? [{count: nativeCount}] : rows
  }}
  const options = {user: {role: 'INSTRUCTOR'}, filters: normalizeExportFilters({startDate: '2026-01-01', endDate: '2026-09-30',
    zoneIds: [FIRST_ZONE_ID], usageIds: [SECOND_ZONE_ID], waterBodyTypes: ['SUPERFICIELLE'], sandreZoneIds: [SECOND_ZONE_ID]}),
  allowedZoneIds: [FIRST_ZONE_ID], client}
  t.is(await queryExportRows(options), rows)
  t.is(queries.length, 2)
  const countSql = queries[0].strings.join(' ')
  const rowsSql = queries[1].strings.join(' ')
  const scope = rowsSql.slice(rowsSql.indexOf('FROM "ChunkValue" cv'), rowsSql.indexOf('ORDER BY p.name')).trim()
  t.true(countSql.includes(scope))
  t.regex(countSql, /AND c\.metadata->>'nativeTemporal' = 'true'/)
  t.true(queries[0].values.includes(FIRST_ZONE_ID))
  t.true(queries[0].values.includes(SECOND_ZONE_ID))
  t.true(queries[0].values.includes('SUPERFICIELLE'))
  nativeCount = 100_001n
  queries.length = 0
  const error = await t.throwsAsync(queryExportRows(options))
  t.is(error.status, 400)
  t.regex(error.message, /100 000.*Réduisez la période/)
  t.is(queries.length, 1)
  nativeCount = 0n
  queries.length = 0
  t.is(await queryExportRows(options), rows)
  t.is(queries.length, 2)
})

test('rowToExportObject identifie les données télérelevées', t => {
  t.is(rowToExportObject({isTelemetry: true}).donneeTelerelevee, 'Oui')
  t.is(rowToExportObject({isTelemetry: false}).donneeTelerelevee, 'Non')
  t.is(rowToExportObject({}).donneeTelerelevee, 'Non')
})

test('rowToExportObject traduit les caractéristiques du point', t => {
  const point = rowToExportObject({
    nature: 'PLAN_EAU',
    withdrawalType: 'STOCKAGE',
    isZre: true
  })

  t.is(point.originePoint, 'Plan d’eau')
  t.is(point.typePrelevementRejet, 'Stockage')
  t.is(point.zre, 'Oui')
  t.is(rowToExportObject({isZre: false}).zre, 'Non')
  t.is(rowToExportObject({isZre: null}).zre, 'Non renseigné')
})

test('rowToExportObject francise les types de valeur', t => {
  t.is(rowToExportObject({metricTypeCode: 'volume'}).typeValeur, 'Cumulée sur période')
  t.is(rowToExportObject({metricTypeCode: 'index'}).typeValeur, 'Ponctuelle')
  t.is(rowToExportObject({metricTypeCode: 'débit'}).typeValeur, 'Ponctuelle')
})

test('rowToExportObject conserve les colonnes temporelles adaptées au type de valeur', t => {
  const volume = rowToExportObject({
    metricTypeCode: 'volume',
    frequency: '1 month',
    periodStart: new Date('2026-06-01T00:00:00.000Z'),
    periodEnd: new Date('2026-07-01T00:00:00.000Z')
  })
  const index = rowToExportObject({
    metricTypeCode: 'index',
    frequency: 'instant',
    periodStart: new Date('2026-06-30T12:15:00.000Z'),
    periodEnd: new Date('2026-06-30T12:30:00.000Z')
  })

  t.is(volume.dateMesure, '')
  t.is(volume.dateDebutPeriode, '2026-06-01')
  t.is(volume.dateFinPeriode, '2026-06-30')
  t.is(index.dateMesure, '2026-06-30')
  t.is(index.heureMesure, '12:15:00')
  t.is(index.dateDebutPeriode, '')
})

test('normalizeExportFilters garde les anciens exports compatibles', t => {
  t.deepEqual(normalizeExportFilters({
    startDate: '2026-01-01',
    endDate: '2026-01-31',
    zoneIds: ['zone-1']
  }), {
    startDate: '2026-01-01',
    endDate: '2026-01-31',
    includeMeterReadings: false,
    pointIds: [],
    preleveurIds: [],
    metricTypeCodes: [],
    usageIds: [],
    zoneIds: ['zone-1'],
    sandreZoneIds: [],
    sandreZones: [],
    waterBodyTypes: []
  })
})

test('les périodes compteur exportées suivent les dates et heures Paris sans arrondir les instants', t => {
  const row = {metricTypeCode: 'volume', calculationStrategy: 'METER', frequency: 'irregular',
    periodStart: new Date('2025-12-31T23:00:00.123Z'), periodEnd: new Date('2026-01-01T23:00:00Z')}
  t.like(rowToExportObject(row), {
    dateDebutPeriode: '2026-01-01', heureDebutPeriode: '00:00:00.123', dateHeureDebutPeriode: '2026-01-01 00:00:00.123',
    dateFinPeriode: '2026-01-02', heureFinPeriode: '00:00:00', dateHeureFinPeriode: '2026-01-02 00:00:00'
  })
  t.like(rowToExportObject({...row, calculationStrategy: 'GENERIC'}), {
    dateDebutPeriode: '2025-12-31', heureDebutPeriode: '23:00:00', dateFinPeriode: '2026-01-01'
  })
  t.like(rowToExportObject({...row, periodStart: null, periodEnd: null}), {dateHeureDebutPeriode: '', dateHeureFinPeriode: ''})
})

test('les exports compteur respectent les journées Paris de 23 et 25 heures', t => {
  for (const [start, end, day, followingDay] of [
    ['2026-03-28T23:00:00Z', '2026-03-29T22:00:00Z', '2026-03-29', '2026-03-30'],
    ['2026-10-24T22:00:00Z', '2026-10-25T23:00:00Z', '2026-10-25', '2026-10-26']
  ]) {
    t.like(rowToExportObject({metricTypeCode: 'volume', calculationStrategy: 'METER', frequency: 'irregular',
      periodStart: start, periodEnd: end}), {
      dateHeureDebutPeriode: `${day} 00:00:00`, dateHeureFinPeriode: `${followingDay} 00:00:00`
    })
  }
})

test('les volumes télérelevés exportés identifient leur compteur sans changer les anciennes données', t => {
  const row = {isTelemetry: true, metricTypeCode: 'volume', valueKind: 'COMPUTED', value: '12.3456',
    calculationStrategy: 'METER', compteurId: FIRST_ZONE_ID, serialNumber: 'SYNTHETIC-001', identifier: 'meter-ref'}
  const exported = rowToExportObject(row)
  t.like(exported, {compteurId: FIRST_ZONE_ID, numeroCompteur: 'SYNTHETIC-001', identifiantCompteur: 'meter-ref', valeur: 12.3456,
    origineDonnee: 'Calculée à partir des index du compteur', donneeTelerelevee: 'Oui'})
  const ordinary = rowToExportObject({metricTypeCode: 'volume', value: '10', valueKind: 'DECLARED'})
  t.like(ordinary, {compteurId: '', numeroCompteur: '', valeur: 10, origineDonnee: 'Donnée brute'})
})

test('les index physiques restent ADMIN-only à la création, au traitement et au téléchargement', t => {
  for (const role of ['DECLARANT', 'INSTRUCTOR', 'SERVICE_ACCOUNT']) {
    t.is(t.throws(() => assertMeterReadingExportAccess({role}, {includeMeterReadings: true})).status, 403)
    t.notThrows(() => assertMeterReadingExportAccess({role}, {includeMeterReadings: false}))
  }
  t.notThrows(() => assertMeterReadingExportAccess({role: 'ADMIN'}, {includeMeterReadings: true}))
  t.false(normalizeExportFilters({includeMeterReadings: 'true'}).includeMeterReadings)
})

test('export XLSX sépare les index physiques exacts des volumes et conserve les exclus', async t => {
  const physical = meterReadingToExportObject({readingId: 'reading-1', meterId: FIRST_ZONE_ID, serialNumber: '001234',
    pointIds: SECOND_ZONE_ID, pointNames: 'Point synthétique', observedAt: new Date('2026-09-01T22:02:43.123Z'),
    localDateTime: '2026-09-02 00:02:43.123', index: '1234567890123456.1234', admissible: false, quality: 'Y', reason: 'EXCLUDED_QUALITY'})
  t.is(physical.index, '1234567890123456.1234')
  t.is(physical.status, 'Exclu')
  t.is(physical.observedAt, '2026-09-01T22:02:43.123Z')
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(await buildXlsxBuffer([rowToExportObject({value: '12', metricTypeCode: 'volume'})], {meterRows: [physical]}))
  t.deepEqual(workbook.worksheets.map(sheet => sheet.name), ['Données', 'Index des compteurs'])
  const sheet = workbook.getWorksheet('Index des compteurs')
  t.is(sheet.rowCount, 2)
  t.is(sheet.getRow(2).getCell(3).value, '001234')
  t.is(sheet.getRow(2).getCell(9).value, physical.index)
  t.is(sheet.getRow(2).getCell(9).type, ExcelJS.ValueType.String)
  t.is(sheet.getRow(2).getCell(10).value, 'Exclu')
  const legacyWorkbook = new ExcelJS.Workbook()
  await legacyWorkbook.xlsx.load(await buildXlsxBuffer([]))
  t.deepEqual(legacyWorkbook.worksheets.map(item => item.name), ['Données'])
})

test('requête index dédoublonne les compteurs et filtre les jours Paris et tous les périmètres', async t => {
  let query
  const filters = normalizeExportFilters({startDate: '2026-09-02', endDate: '2026-09-16', zoneIds: [FIRST_ZONE_ID],
    usageIds: [SECOND_ZONE_ID], sandreZoneIds: [SECOND_ZONE_ID], waterBodyTypes: ['SUPERFICIELLE']})
  const client = {$queryRaw: async (...args) => {query = Prisma.sql(...args); return []}}
  await queryMeterReadingExportRows({user: {role: 'ADMIN'}, filters, allowedZoneIds: [FIRST_ZONE_ID], client})
  const sql = query.strings.join(' ')
  t.regex(sql, /SELECT DISTINCT a\."compteurId", p\.id/)
  t.regex(sql, /GROUP BY "compteurId"/)
  t.regex(sql, /r\."currentRevisionId"/)
  t.regex(sql, /AT TIME ZONE 'Europe\/Paris'/)
  t.regex(sql, /PointPrelevementZone/)
  t.regex(sql, /DeclarantPointPrelevementSecondaryUsage/)
  t.regex(sql, /ST_Covers/)
  t.true(query.values.includes('SUPERFICIELLE'))
  const error = await t.throwsAsync(queryMeterReadingExportRows({user: {role: 'INSTRUCTOR'}, filters, allowedZoneIds: [], client}))
  t.is(error.status, 403)
})

test('la lecture des index exige ADMIN même si includeMeterReadings est absent ou faux', async t => {
  await Promise.all([undefined, false].map(async includeMeterReadings => {
    const client = {$queryRaw: () => { t.fail('Aucune lecture index avant autorisation') }}
    const error = await t.throwsAsync(queryMeterReadingExportRows({
      user: {role: 'INSTRUCTOR'}, filters: {includeMeterReadings}, allowedZoneIds: [], client
    }))
    t.is(error.status, 403)
  }))
})

test('requête volumes conserve une ligne par mesure avec le compteur et les filtres existants', async t => {
  let query
  await queryExportRows({user: {role: 'INSTRUCTOR'}, filters: normalizeExportFilters({startDate: '2026-09-02', endDate: '2026-09-16'}),
    allowedZoneIds: [], client: {$queryRaw: async (...args) => {query = Prisma.sql(...args); return []}}})
  const sql = query.strings.join(' ')
  t.regex(sql, /LEFT JOIN "Compteur" compteur ON compteur\.id = c\."compteurId"/)
  t.notRegex(sql, /JOIN "MeterAllocation"/)
  t.regex(sql, /AND false/)
  t.regex(sql, /s\.status = 'COMPLETED'/)
})

test('getUsageFilterSql filtre aussi par usage secondaire sans joindre les lignes exportées', t => {
  const usageId = '123e4567-e89b-42d3-a456-426614174002'
  const query = getUsageFilterSql([usageId])
  const sql = query.strings.join(' ')

  t.regex(sql, /AND EXISTS/)
  t.regex(sql, /DeclarantPointPrelevementSecondaryUsage/)
  t.regex(sql, /export_secondary_usage_link\."exploitationId" = export_dpp\.id/)
  t.is(query.values.filter(value => value === usageId).length, 4)
})

test('toSandreZoneOption expose un contrat sans géométrie', t => {
  t.deepEqual(toSandreZoneOption({
    id: FIRST_ZONE_ID,
    code: 'SUP001',
    name: 'Zone superficielle',
    type: 'SUP',
    coordinates: 'non exposées'
  }), {
    id: FIRST_ZONE_ID,
    code: 'SUP001',
    name: 'Zone superficielle',
    type: 'SUP',
    source: 'SANDRE_ZAS'
  })
})

test('getAccessibleSandreZones échoue fermé sans territoire instructeur', async t => {
  const client = {
    $queryRaw: () => t.fail('Aucune requête ne doit être exécutée sans zone autorisée.')
  }

  t.deepEqual(await getAccessibleSandreZones({
    user: {id: 'instructor-1', role: 'INSTRUCTOR'},
    allowedZoneIds: [],
    client
  }), [])
})

test('getAccessibleSandreZones limite les résultats aux points du périmètre autorisé', async t => {
  let query
  const zones = [{id: FIRST_ZONE_ID, code: 'SUP001', name: 'Zone 1', type: 'SUP'}]
  const client = {
    async $queryRaw(value) {
      query = value
      return zones
    }
  }

  const result = await getAccessibleSandreZones({
    user: {id: 'instructor-1', role: 'INSTRUCTOR'},
    allowedZoneIds: [SECOND_ZONE_ID],
    sandreZoneIds: [FIRST_ZONE_ID],
    client
  })
  const sql = query.strings.join(' ')

  t.deepEqual(result, zones)
  t.regex(sql, /sandre_zone\.active = true/)
  t.regex(sql, /ST_Covers\(sandre_zone\.coordinates, accessible_point\.coordinates\)/)
  t.regex(sql, /"PointPrelevementZone" accessible_ppz/)
  t.true(query.values.includes(FIRST_ZONE_ID))
  t.true(query.values.includes(SECOND_ZONE_ID))
})

test('getAccessibleSandreZones ne restreint pas un administrateur aux rattachements territoriaux', async t => {
  let query
  const client = {
    async $queryRaw(value) {
      query = value
      return []
    }
  }

  await getAccessibleSandreZones({
    user: {id: 'admin-1', role: 'ADMIN'},
    allowedZoneIds: [SECOND_ZONE_ID],
    client
  })

  t.notRegex(query.strings.join(' '), /PointPrelevementZone/)
})

test('getSandreZoneFilterSql combine les zones par existence spatiale sans type de milieu', t => {
  const query = getSandreZoneFilterSql([FIRST_ZONE_ID, SECOND_ZONE_ID])
  const sql = query.strings.join(' ')

  t.regex(sql, /"SandreAlertZone" export_sandre_zone/)
  t.notRegex(sql, /export_sandre_zone\.active/)
  t.regex(sql, /ST_Covers\(export_sandre_zone\.coordinates, p\.coordinates\)/)
  t.notRegex(sql, /waterBodyType/)
  t.deepEqual(query.values, [FIRST_ZONE_ID, SECOND_ZONE_ID])
})

test('les exports natifs conservent décimales, nature, remarques et bornes locales exactes', async t => {
  const row = {
    metricTypeCode: 'volume', frequency: '1 month', periodStart: new Date('2024-01-31T20:00:00.000Z'),
    periodEnd: new Date('2024-02-29T20:00:00.000Z'), value: '1234.123456789012345', remark: 'Valeur relevée',
    chunkMetadata: {nativeTemporal: true, timezone: 'Indian/Reunion', valueType: 'cumulative'}
  }
  const exported = rowToExportObject(row)
  t.like(exported, {dateDebutPeriode: '2024-02-01', heureDebutPeriode: '00:00:00.000', dateFinPeriode: '2024-03-01',
    heureFinPeriode: '00:00:00.000', valeur: row.value, remarque: row.remark, fuseauHoraire: 'Indian/Reunion', borneFinExclusive: 'Oui'})
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(await buildXlsxBuffer([exported]))
  const sheet = workbook.worksheets[0]
  const headers = sheet.getRow(1).values
  const valueColumn = headers.indexOf('Valeur')
  t.is(sheet.getRow(2).getCell(valueColumn).value, '1234.123456789012345')
})

test('un instant natif garde ses secondes et un débit moyen garde sa période', t => {
  const instant = new Date('2026-10-24T22:03:04.567Z')
  const row = {metricTypeCode: 'débit', periodStart: instant, periodEnd: instant, value: '3.6',
    chunkMetadata: {nativeTemporal: true, valueType: 'instantaneous'}}
  t.like(rowToExportObject(row), {dateMesure: '2026-10-25', heureMesure: '02:03:04.567', typeValeur: 'Ponctuelle'})
  t.like(rowToExportObject({...row, periodEnd: new Date('2026-10-24T22:04:04.567Z'),
    chunkMetadata: {nativeTemporal: true, valueType: 'average'}}), {
    dateMesure: '', dateDebutPeriode: '2026-10-25', heureFinPeriode: '02:04:04.567', typeValeur: 'Moyenne', borneFinExclusive: 'Oui'
  })
})
