import test from 'ava'
import ExcelJS from 'exceljs'
import {parseGidafWorkbook} from '../workbook.js'

const code = '0000000123'
const year = 2026
const amont = "Point d'alimentation (amont)"
const aval = 'Point de rejet en milieu naturel direct (aval)'
const defaultPoint = ['Puits', amont, '4,1 / 45,1', 'Eaux souterraines', 'XY012']
const monthly = '01/07/2026 à 31/07/2026'

async function workbook({points = [defaultPoint], results = [], summary = {}} = {}) {
  const xlsx = new ExcelJS.Workbook()
  const site = xlsx.addWorksheet('Synthèse établissement')
  site.addRows(Object.entries({
    'Nom de l’établissement :': 'Site fictif',
    'Code établissement :': 123,
    'SIRET :': '12345678901234',
    'Thématique :': 'Consommation en eau',
    'Année de déclaration :': '2026',
    ...summary
  }))
  site.addRows([[], ['Points de surveillance :'], ['Nom', 'Type de point', 'Longitude / Latitude (WGS84)', 'Milieu', "Code SANDRE\nmasse d'eau"], ...points])
  const measures = xlsx.addWorksheet('Résultats')
  measures.addRows([['Mois de déclaration', 'Point de surveillance', 'Période de mesure', 'Nom du paramètre', 'Code SANDRE du paramètre', 'Résultat', 'Unité', 'Numéro de série du compteur'], ...results])
  return xlsx.xlsx.writeBuffer()
}

function volume(period, value, point = 'Puits') {
  return ['07/2026', point, period, "Volume d'eau prélevé", 8266, value, 'm³']
}

async function parse(options) {
  return parseGidafWorkbook(await workbook(options), {code, year})
}

test('la date de mesure détermine la période, le total mensuel couvre ses jours', async t => {
  const {name, siret, code: parsedCode, points, issues} = await parse({
    results: [volume('01/07/2026', 3), volume('02/07/2026', 1), volume(monthly, '4,0'), volume(monthly, 4), volume('01/08/2026', 0)]
  })
  t.deepEqual({name, siret, code: parsedCode, issues}, {name: 'Site fictif', siret: '12345678901234', code, issues: []})
  const [p] = points
  t.is(p.longitude, 4.1)
  t.is(p.latitude, 45.1)
  t.is(p.nature, 'NAPPE')
  t.deepEqual(p.identifiers, {codeAIOT: code, codeSANDREMasseDEau: 'XY012'})
  t.true(p.reliable)
  t.deepEqual(p.measures, [
    {type: 'volume', start: '2026-07-01', end: '2026-07-31', value: 4, unit: 'm3'},
    {type: 'volume', start: '2026-08-01', end: '2026-08-01', value: 0, unit: 'm3'}
  ])
  t.deepEqual(p.detail.map(raw => raw.reason).sort(), ['COVERED_BY_MONTH', 'COVERED_BY_MONTH', 'DUPLICATE'])
})

test('deux noms avec les mêmes coordonnées et le même code BSS restent deux points', async t => {
  const {points} = await parse({points: [
    ['Forage A / BSS000AAAA', amont, '4 / 45', 'Eau potable (réseau AEP)'],
    ['Forage B / BSS000AAAA', amont, '4 / 45', 'Eau potable (réseau AEP)']
  ]})
  t.is(points.length, 2)
  t.true(points.every(p => p.identifiers.codeBSS === 'BSS000AAAA' && p.nature === 'AEP' && p.waterBodyType === null))
})

test('classe les volumes rejetés, les moyennes en m³/j et les index avec compteur', async t => {
  const {points, issues} = await parse({
    points: [['Sortie', aval, '4 / 45', 'Eaux superficielles']],
    results: [
      ['07/2026', 'Sortie', monthly, "Volume d'eau rejeté", '', 82, 'm3'],
      ['07/2026', 'Sortie', monthly, 'Volume moyen journalier', '1552', 30, 'm3/j'],
      ['07/2026', 'Sortie', new Date('2026-07-15T00:00:00Z'), 'Index du compteur', '', 100, 'm3', 'M1'],
      ['07/2026', 'Sortie', '15/07/2026', 'Index du compteur', '', 150, 'm3', 'M2'],
      ['07/2026', 'Sortie', '15/07/2026', 'Index du compteur', '', 9, 'm3'],
      ['07/2026', 'Sortie', '15/07/2026', 'Plafond autorisé', '', 200, 'm3']
    ]
  })
  t.deepEqual(issues, [])
  t.is(points[0].flowType, 'REJET')
  t.deepEqual(points[0].measures.map(({type, value, meter}) => [type, value, meter]),
    [['volume', 82, undefined], ['index', 100, 'M1'], ['index', 150, 'M2']])
  const covered = points[0].detail.filter(row => row.reason === 'COVERED_BY_MONTH')
  t.is(covered.length, 31)
  t.true(covered.every(row => row.value === 30 && row.unit === 'm3'))
  t.deepEqual(points[0].detail.filter(row => row.reason !== 'COVERED_BY_MONTH').map(({reason, value, unit}) => [reason, value, unit]),
    [['DAILY_DISCHARGE_DISTRIBUTED', 30, 'm3/j'], ['MISSING_METER', 9, 'm3'], ['UNKNOWN_PARAMETER', 200, 'm3']])
})

test('les anomalies isolent le point concerné, les zéros restent des résultats', async t => {
  const {points, issues} = await parse({
    points: [defaultPoint, ['Autre', amont, '', 'Eaux souterraines']],
    results: [volume('01/07/2026', 1), volume('01/07/2026', 2), volume('31/02/2026', 3),
      volume('03/07/2026', null), volume('04/07/2026', -1), volume('01/07/2026', 0, 'Autre')]
  })
  t.false(points[0].reliable)
  t.true(points[1].reliable)
  t.deepEqual(issues.map(issue => issue.code).sort(), ['CONFLICTING_VALUES', 'INVALID_PERIOD', 'INVALID_VALUE', 'INVALID_VALUE'])
  t.is(points[1].measures[0].value, 0)
})

test('deux périodes qui se recouvrent sans total mensuel ne sont pas cumulées', async t => {
  const {points, issues} = await parse({results: [volume('01/07/2026 à 07/07/2026', 13), volume('05/07/2026 à 10/07/2026', 15)]})
  t.false(points[0].reliable)
  t.is(issues[0].code, 'OVERLAPPING_PERIODS')
})

test('refuse une identité, une année ou un nom de point ambigus', async t => {
  await t.throwsAsync(parse({summary: {'Code établissement :': '0000000999'}}), {message: /code établissement.*diffère/u})
  await t.throwsAsync(parse({summary: {'Année de déclaration :': 2024}}), {message: /année.*diffère/u})
  await t.throwsAsync(parse({points: [defaultPoint, ['PUITS', ...defaultPoint.slice(1)]]}), {message: /point GIDAF.*double/u})
  await t.throwsAsync(parse({results: [volume(monthly, 1, 'Point inconnu')]}), {message: /absent de la synthèse/u})
})

test('une unité, une période d’index ou un flux incompatibles ne remplacent pas une mesure', async t => {
  const wrongUnit = volume(monthly, 2)
  wrongUnit[6] = 'm3/h'
  const {points, issues} = await parse({results: [
    wrongUnit,
    ['07/2026', 'Puits', monthly, 'Index compteur', '', 3, 'm3', 'M1'],
    ['07/2026', 'Puits', monthly, 'Volume rejeté', '', 7, 'm3']
  ]})
  t.deepEqual(points[0].measures, [])
  t.false(points[0].reliable)
  t.deepEqual(issues.map(issue => issue.code), ['UNSUPPORTED_UNIT', 'INVALID_PERIOD', 'FLOW_CONFLICT'])
})

function discharge(period, value, unit = 'm³/j') {
  return ['07/2026', 'Sortie', period, 'Volume moyen journalier', '1552', value, unit]
}

test('la moyenne de rejet couvre chaque date réelle, y compris le 29 février, et une mesure directe prime', async t => {
  const xlsx = await workbook({summary: {'Année de déclaration :': '2024'}, points: [['Sortie', aval, '4 / 45', 'Eaux superficielles']], results: [
    discharge('28/02/2024 au 02/03/2024', '9,5'), discharge('29/02/2024 au 01/03/2024', 9.5),
    ['07/2026', 'Sortie', '01/03/2024', 'Volume rejeté', '', 9.5, 'm³'], discharge('05/03/2024', 0)
  ]})
  const {points: [point], issues} = await parseGidafWorkbook(xlsx, {code, year: 2024})
  t.deepEqual(issues, [])
  t.deepEqual(point.measures.map(row => [row.start, row.end, row.value, row.unit, row.dailyRatePeriod]), [
    ['2024-02-28', '2024-02-28', 9.5, 'm3', {start: '2024-02-28', end: '2024-03-02'}],
    ['2024-02-29', '2024-02-29', 9.5, 'm3', {start: '2024-02-29', end: '2024-03-01'}],
    ['2024-03-01', '2024-03-01', 9.5, 'm3', undefined],
    ['2024-03-02', '2024-03-02', 9.5, 'm3', {start: '2024-02-28', end: '2024-03-02'}],
    ['2024-03-05', '2024-03-05', 0, 'm3', {start: '2024-03-05', end: '2024-03-05'}]
  ])
})

test('écarte les moyennes en amont et bloque les séries de rejet ambiguës ou invalides', async t => {
  const upstream = discharge('01/01/2026', 8)
  upstream[1] = 'Puits'
  const mismatch = discharge('01/01/2026', 8)
  mismatch[4] = '8266'
  const {points: [withdrawal, dischargePoint], issues} = await parse({points: [defaultPoint, ['Sortie', aval, '4 / 45', 'Eaux superficielles']], results: [
    upstream, volume('01/01/2026', 7), discharge('01/01/2026 au 02/01/2026', 10), discharge('02/01/2026', 9),
    discharge('04/01/2026', 10, 'm³'), discharge('31/12/2025 au 02/01/2026', 5), discharge('31/02/2026', 2),
    discharge('05/01/2026', -3), mismatch
  ]})
  t.true(withdrawal.reliable)
  t.deepEqual(withdrawal.measures.map(r => r.value), [7])
  t.is(withdrawal.detail[0].reason, 'FLOW_CONFLICT')
  t.false(dischargePoint.reliable)
  t.deepEqual(issues.map(issue => issue.code).sort(), ['CONFLICTING_VALUES', 'INVALID_PERIOD', 'INVALID_VALUE', 'OUTSIDE_YEAR', 'PARAMETER_CONFLICT', 'UNSUPPORTED_UNIT'])
})
