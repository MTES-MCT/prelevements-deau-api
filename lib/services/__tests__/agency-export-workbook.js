import {mkdtemp, rm, stat} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'ava'
import ExcelJS from 'exceljs'
import {agencyExportGlossary, writeAgencyWorkbook} from '../agency-export.js'

test('le fichier Excel conserve identifiants texte, chiffres, zéros, dates et valeurs manquantes', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agency-workbook-'))
  t.teardown(() => rm(dir, {recursive: true, force: true}))
  const filename = path.join(dir, 'classeur.xlsx')
  const rows = {preleveurs: [], points: [
    {id: '0008', countingCodes: ['0007', '0009'], meterIds: ['0001', '0003'], sirets: ['00000000000001', '00000000000002'],
      origin: 'Cours d’eau', codeBSS: '0001', codeOPR: '0012', usages: ['Irrigation', 'Industrie'],
      x: 400123.4, y: 6432100.2, coordinateSystem: 'Lambert-93 (m)'},
    {id: '0009', meterIds: ['0002'], x: 55.55, y: -21.2, coordinateSystem: 'WGS84 (°)'}
  ], compteurs: [
    {meterId: '0001', startDate: '2025-11-01', endDate: '2026-10-31', startIndex: 0, endIndex: 0, volume: 0,
      shared: false, countingCodes: ['0015', '0007'], exploitationCountingCodes: ['0007', '0009'],
      startSource: 'Saisie manuelle', endSource: 'Télérelève',
      allocations: [{debtorNumber: '00001', countingCodes: ['0007'], percentage: 100, startDate: '2026-01-01', endDate: '2026-10-31', validityEndDate: null}]},
    {meterId: '0002', shared: true, sirets: ['00000000000002', '00000000000003'], startIndex: '12345678901234567.89', allocations: [
      {debtorNumber: '00002', countingCodes: ['0020', '0030'], percentage: 57.14, startDate: '2026-01-01', endDate: '2026-10-31', validityEndDate: '2027-01-31'},
      {debtorNumber: '00003', percentage: 42.86, startDate: '2026-01-01', endDate: '2026-10-31'}
    ]},
    {meterId: '0003', exploitationCountingCodes: ['0012'], startDate: '2025-11-01', startIndexDate: '2025-10-31',
      startIndex: 1000, endIndex: 1300, volume: 300, remark: 'Référence à vérifier.',
      startSource: 'Fichier OUGC', endSource: 'Saisie manuelle',
      allocations: [{debtorNumber: '00004', percentage: 32.2401, startDate: '2026-05-01', endDate: '2026-07-14', validityEndDate: '2026-07-14'}]},
    {meterId: '0004', countingCodes: ['0030'], startDate: '2025-11-01', remark: 'Index manquant.',
      changeReason: '=Compteur remplacé, n° 000012', shortRemark: 'Changement de compteur signalé', startSource: 'Télérelève'}
  ]}
  t.is(await writeAgencyWorkbook({filename, rows}), 4)
  t.is((await stat(filename)).mode & 0o777, 0o600)
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.readFile(filename)
  t.deepEqual(workbook.worksheets.map(s => s.name), ['Préleveurs', 'Compteurs', 'Points de prélèvement', 'Répartitions', 'Lexique'])
  const sheet = workbook.getWorksheet('Compteurs')
  t.is(workbook.getWorksheet('Préleveurs').getCell('A1').value, 'ID du préleveur (PE)')
  t.is(sheet.getCell('A1').value, 'ID du compteur (PE)')
  t.is(sheet.getCell('A2').value, '0001')
  t.is(sheet.columnCount, 18)
  t.is(sheet.autoFilter, 'A1:R5')
  t.deepEqual(sheet.getRow(1).values.slice(15), ['Source de l’index de début', 'Source de l’index de fin', 'Changement de compteur', 'Remarque'])
  t.is(sheet.getCell('B1').value, 'Code de comptage')
  t.is(sheet.getCell('B2').value, '0015 ; 0007 ; 0009')
  t.is(sheet.getCell('B3').value, null)
  t.is(sheet.getCell('B4').value, '0012')
  t.is(sheet.getCell('B5').value, '0030')
  t.is(sheet.getCell('F2').value, 'N')
  t.is(sheet.getCell('G1').value, 'Coefficient de lecture des index')
  t.is(sheet.getCell('G2').value, 1)
  t.is(sheet.getCell('H2').value.toISOString(), '2025-11-01T00:00:00.000Z')
  t.is(sheet.getCell('J2').value.toISOString(), '2026-10-31T00:00:00.000Z')
  t.is(sheet.getCell('L2').value, 0)
  t.is(sheet.getCell('I3').value, '12345678901234567.89')
  t.is(sheet.getCell('L3').value, null)
  t.is(sheet.getCell('M3').value, '00000000000002 ; 00000000000003')
  t.is(sheet.getCell('M3').numFmt, '@')
  t.deepEqual(sheet.getCell('N2').value, sheet.getCell('H2').value)
  t.is(sheet.getCell('H4').value.toISOString(), '2025-11-01T00:00:00.000Z')
  t.is(sheet.getCell('I4').value, 1000)
  t.is(sheet.getCell('L4').value, 300)
  t.is(sheet.getCell('N4').numFmt, 'dd/mm/yyyy')
  t.is(sheet.getCell('N4').value.toISOString(), '2025-10-31T00:00:00.000Z')
  t.is(sheet.getCell('N5').value, null)
  t.is(sheet.getCell('O2').value, 'Saisie manuelle')
  t.is(sheet.getCell('P2').value, 'Télérelève')
  t.is(sheet.getCell('O4').value, 'Fichier OUGC')
  t.is(sheet.getCell('R4').value, null)
  t.is(sheet.getCell('O5').value, null)
  t.is(sheet.getCell('Q5').value, '=Compteur remplacé, n° 000012')
  t.is(sheet.getCell('Q5').type, ExcelJS.ValueType.String)
  t.is(sheet.getCell('R5').value, 'Changement de compteur signalé')
  const points = workbook.getWorksheet('Points de prélèvement')
  t.is(points.getCell('A1').value, 'ID du point (PE)')
  t.is(points.getCell('F1').value, 'Code de comptage')
  t.is(points.getCell('F2').value, '0007 ; 0009')
  t.is(points.getCell('G2').value, '0001 ; 0003')
  t.is(points.getCell('F3').value, null)
  t.is(points.getCell('G3').value, '0002')
  t.is(points.autoFilter, 'A1:O3')
  t.deepEqual(points.getRow(2).values.slice(8), ['00000000000001 ; 00000000000002', 'Cours d’eau', '0001', '0012',
    'Irrigation ; Industrie', 400123.4, 6432100.2, 'Lambert-93 (m)'])
  t.is(points.getCell('M2').numFmt, '0.00')
  t.is(points.getCell('N3').value, -21.2)
  t.is(points.getCell('N3').numFmt, '0.000000')
  const allocations = workbook.getWorksheet('Répartitions')
  t.deepEqual(allocations.getRow(1).values.slice(1), ['Code de comptage', 'Numéro de redevable Agence', 'Part',
    'Début dans la campagne', 'Fin dans la campagne', 'Date de fin de la clé de répartition', 'ID du compteur (PE)'])
  t.is(allocations.autoFilter, 'A1:G5')
  t.is(allocations.rowCount, 5)
  t.deepEqual(allocations.getSheetValues().slice(2).map(row => [row[1], row[2], row[3], row[7]]), [
    ['0007', '00001', 1, '0001'], ['0020 ; 0030', '00002', 0.5714, '0002'],
    [undefined, '00003', 0.4286, '0002'], [undefined, '00004', 0.322401, '0003']
  ])
  t.is(allocations.getCell('C2').numFmt, '0%')
  t.is(allocations.getCell('C5').numFmt, '0.0###%')
  t.is(allocations.getCell('D2').numFmt, 'dd/mm/yyyy')
  t.is(allocations.getCell('E2').numFmt, 'dd/mm/yyyy')
  t.is(allocations.getCell('D2').value.toISOString(), '2026-01-01T00:00:00.000Z')
  t.is(allocations.getCell('E5').value.toISOString(), '2026-07-14T00:00:00.000Z')
  t.is(allocations.getCell('F2').value, null)
  t.is(allocations.getCell('F3').numFmt, 'dd/mm/yyyy')
  t.is(allocations.getCell('F3').value.toISOString(), '2027-01-31T00:00:00.000Z')
  t.deepEqual(allocations.getCell('F5').value, allocations.getCell('E5').value)
  const glossary = workbook.getWorksheet('Lexique')
  t.deepEqual(glossary.getRow(1).values.slice(1), ['Onglet', 'Terme ou colonne', 'Définition'])
  const expectedRows = agencyExportGlossary.flatMap(section => section.fields.map(field =>
    [section.name, field.name, field.description]))
  t.deepEqual(glossary.getSheetValues().slice(2).map(row => row.slice(1)), expectedRows)
  const definitions = new Map()
  glossary.eachRow((row, number) => {
    if (number === 1) return
    const [, scope, term, definition] = row.values
    t.truthy(definition?.trim())
    definitions.set(`${scope}/${term}`, definition)
  })
  for (const dataSheet of workbook.worksheets.slice(0, -1)) {
    for (const title of dataSheet.getRow(1).values.slice(1)) {
      t.true(definitions.has(`${dataSheet.name}/${title}`))
    }
  }
  t.regex(definitions.get('Compteurs/Remarque'), /incomplète/)
  t.regex(definitions.get('Compteurs/Index de début (m³)'), /veille/)
  t.false(definitions.has('Compteurs/Code(s) de comptage des exploitations (PE)'))
  t.false(definitions.has('Compteurs/Clé de répartition par redevable'))
  t.regex(definitions.get('Tout le classeur/Cellule vide'), /0/)
  t.regex(definitions.get('Compteurs/Volume de campagne (m³)'), /parts publiées/)
})
