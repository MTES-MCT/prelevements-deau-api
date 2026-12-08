import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'
import test from 'ava'
import ExcelJS from 'exceljs'
import {runGidafPilot, saveReport, volumeImpact} from '../report.js'
import {volumeImpactByFlow} from '../storage.js'

test('un total mensuel remplacé par plusieurs jours est déduit une seule fois du bilan', t => {
  const prior = [{id: 'mois', value: '12.3'}]
  const row = {metric: 'volume', action: 'updated', peValues: prior, gidafValue: '5.1'}
  t.deepEqual(volumeImpact([row, {...row, gidafValue: '7.3'},
    {...row, action: 'blocked'}, {...row, metric: 'index'}]), {incoming: 12.4, replaced: 12.3, difference: 0.1})
})

test('le bilan calcule séparément les volumes de prélèvement et de rejet', t => {
  const value = {metric: 'volume', action: 'created', peValues: [], gidafValue: '5.1'}
  t.deepEqual(volumeImpactByFlow([{...value, flowType: 'PRELEVEMENT'}, {...value, flowType: 'REJET', gidafValue: '848'}]),
    {PRELEVEMENT: {incoming: 5.1, replaced: 0, difference: 5.1}, REJET: {incoming: 848, replaced: 0, difference: 848}})
})

test('le bilan distingue une absence de données, un fichier invalide et une indisponibilité', async t => {
  const codes = ['0000000001', '0000000002', '0000000003', '0000000004', '0000000005']
  const inputs = []
  const report = await runGidafPilot({
    discovery: {
      sites: codes.map(code => ({code, siret: code === codes[1] || code === codes[0] ? '12345678901234' : null,
        name: 'Établissement ' + code})),
      departments: ['01'], zone: {id: 'zone', name: 'Test'}, issues: []
    },
    year: 2026, database: 'integration_tests', apply: false,
    fetchGidafWorkbook: async code => ({
      status: ['no-analysis', 'unknown-site', 'error', 'ok', 'ok'][codes.indexOf(code)], buffer: Buffer.from(code)
    }),
    parseGidafWorkbook: async (_buffer, {code}) => {
      if (code === codes[3]) throw new Error('Année du fichier invalide')
      return {code, points: [], issues: []}
    },
    reconcile: async input => {
      inputs.push(input)
      return {establishment: {action: 'created'}, points: [], measures: [], issues: []}
    }
  })
  t.deepEqual(inputs.map(i => i.site.code), codes)
  t.true(inputs.slice(0, 4).every(i => i.workbook === null))
  t.is(inputs[4].workbook.code, codes[4])
  t.deepEqual(inputs[0].site.sharedSiretCodes, codes.slice(0, 2))
  t.true(inputs.every(i => !i.apply && i.zoneId === 'zone'))
  t.is(report.summary.errors, 2)
  t.is(report.summary.establishments.created, 5)
  t.is(report.sites[3].status, 'invalid')

  const dir = await mkdtemp(path.join(tmpdir(), 'pdo-report-test-'))
  t.teardown(() => rm(dir, {recursive: true, force: true}))
  await saveReport(dir, report)
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.readFile(path.join(dir, 'bilan.xlsx'))
  t.is(workbook.getWorksheet('Établissements').getCell('A2').value, codes[0])
  t.is(workbook.getWorksheet('Établissements').rowCount, 6)
})
