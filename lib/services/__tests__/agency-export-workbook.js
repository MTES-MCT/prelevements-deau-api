import {mkdtemp, rm, stat} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'ava'
import ExcelJS from 'exceljs'
import {writeAgencyWorkbook} from '../agency-export.js'

test('le fichier Excel conserve identifiants texte, chiffres, zéros, dates et valeurs manquantes', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agency-workbook-'))
  t.teardown(() => rm(dir, {recursive: true, force: true}))
  const filename = path.join(dir, 'classeur.xlsx')
  const rows = {preleveurs: [], points: [], compteurs: [
    {meterId: '0001', startDate: '2025-11-01', endDate: '2026-10-31', startIndex: 0, endIndex: 0, volume: 0, shared: false},
    {meterId: '0002', shared: null, startIndex: '12345678901234567.89', remark: 'À vérifier.'}
  ]}
  t.is(await writeAgencyWorkbook({filename, rows}), 2)
  t.is((await stat(filename)).mode & 0o777, 0o600)
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.readFile(filename)
  t.deepEqual(workbook.worksheets.map(s => s.name), ['Préleveurs', 'Compteurs', 'Points de prélèvement'])
  const sheet = workbook.getWorksheet('Compteurs')
  t.is(sheet.getCell('A2').value, '0001')
  t.is(sheet.getCell('F2').value, 'N')
  t.is(sheet.getCell('H2').value, 1)
  t.is(sheet.getCell('I2').value.toISOString(), '2025-11-01T00:00:00.000Z')
  t.is(sheet.getCell('K2').value.toISOString(), '2026-10-31T00:00:00.000Z')
  t.is(sheet.getCell('M2').value, 0)
  t.is(sheet.getCell('J3').value, '12345678901234567.89')
  t.is(sheet.getCell('M3').value, null)
})
