import process from 'node:process'
import {randomUUID} from 'node:crypto'
import test from 'ava'
import ExcelJS from 'exceljs'
import {prisma} from '../../../../db/prisma.js'
import {requireDisposableDatabase} from '../../../../lib/util/test-helpers/disposable-database.js'
import {indexAgencyReferences, loadAgencyReferences, matchAgencyReferences, hasUnrepresentedAgencyDebtor, hasAgencyReferenceConflict} from '../../../../lib/services/agency-export-reference.js'
import {importAgencyReference, parseAgencyReference} from '../../import-agency-reference.js'

function syntheticReference() {
  const wb = new ExcelJS.Workbook()
  const meters = wb.addWorksheet('Liste compteurs OUGC')
  const points = wb.addWorksheet('Points de prélèvements')
  const id = ['Numéro Dossier', 'Numéro Redevable', 'Numéro du compteur']
  meters.addRow([...id, 'Numéro Constructeur', 'Lib. Type Compteur', 'Forfait Mesure', 'Partagé (O/N)'])
  points.addRow([...id, 'Numéro du point de prélèvement'])
  for (const dossier of ['001', '002']) {
    meters.addRow([dossier, '00001234Z', '0005', '00099', 'Volumétrique', 'Mesure', 'O'])
    points.addRow([dossier, '00001234Z', '0005', '0020'])
  }
  meters.addRow(['003', '00004567Z', '0100', '', 'Électrique', 'Forfait', ''])
  points.addRow(['003', '00004567Z', '0100', '0030'])
  points.addRow(['004', '00004567Z', '0110', '0040'])
  return wb
}

test('le référentiel conserve les dossiers distincts, les zéros initiaux, le type et les lignes orphelines', t => {
  const {records, meterRows, pointOnlyRows} = parseAgencyReference(syntheticReference())
  t.is(meterRows, 3)
  t.is(pointOnlyRows, 1)
  t.is(records[0].countingCode, '0005')
  t.deepEqual(records.map(row => row.dossierNumber), ['001', '002', '003'])
  t.deepEqual(records.map(row => row.meterType), ['volumetric', 'volumetric', 'non-volumetric'])
  t.true(records[2].flatRate)
})

test('le rapprochement exige le bon territoire et des identifiants concordants', t => {
  const {records} = parseAgencyReference(syntheticReference())
  const rows = records.map(row => ({...row, zoneId: 'dropt', siret: '00000000000001'}))
  const references = indexAgencyReferences(rows)
  const lookup = {debtorNumber: '00001234Z', countingCode: '0005', zoneIds: ['dropt'], pointCode: '0020', serialNumber: '00099'}
  t.deepEqual(matchAgencyReferences(references, lookup).map(r => r.dossierNumber), ['001', '002'])
  t.deepEqual(matchAgencyReferences(references, {...lookup, zoneIds: ['ailleurs']}), [])
  const mismatch = {...lookup, serialNumber: '00001'}
  t.deepEqual(matchAgencyReferences(references, mismatch), [])
  t.true(hasAgencyReferenceConflict(references, mismatch))
  t.false(hasAgencyReferenceConflict(references, {...mismatch, zoneIds: ['ailleurs']}))
  t.deepEqual(matchAgencyReferences(references, {...lookup, debtorNumber: 'siret:00001234Z'}), [])
  t.is(matchAgencyReferences(references, {...lookup, countingCode: 'OUGC5'}).length, 2)
  const fallback = {...lookup, debtorNumber: null, siret: '00000000000001'}
  t.is(matchAgencyReferences(references, fallback).length, 2)
  t.deepEqual(matchAgencyReferences(references, {...fallback, pointCode: null}), [])
  const shared = indexAgencyReferences([...rows, {...rows[0], debtorNumber: '00000000B'}])
  t.true(hasUnrepresentedAgencyDebtor(shared, [rows[0]], ['00001234Z']))
  t.deepEqual(matchAgencyReferences(shared, fallback), [])
  const ambiguous = indexAgencyReferences([...rows, {...rows[0], countingCode: '0006'}])
  t.deepEqual(matchAgencyReferences(ambiguous, {...lookup, countingCode: 'OUGC5'}), [])
})

const integration = process.env.DROPT_INTEGRATION_TESTS === '1' ? test.serial : test.skip
integration('simulation, remplacement ciblé et rejeu du référentiel en base', async t => {
  requireDisposableDatabase()
  const [zone, outside] = [{id: randomUUID()}, {id: randomUUID()}]
  await prisma.$executeRaw`INSERT INTO "Zone" (id,code,type,name,coordinates,"createdAt","updatedAt")
    VALUES (${zone.id}::uuid, ${zone.id}, 'SAGE', 'Zone synthétique', ST_Multi(ST_MakeEnvelope(0,0,1,1,4326)), now(), now()),
           (${outside.id}::uuid, ${outside.id}, 'SAGE', 'Zone synthétique hors périmètre', ST_Multi(ST_MakeEnvelope(1,1,2,2,4326)), now(), now())`
  t.teardown(async () => { await prisma.zone.deleteMany({where: {id: {in: [zone.id, outside.id]}}}) })
  const options = {client: prisma, zoneId: zone.id, year: 2026, workbook: syntheticReference()}
  const dryRun = await importAgencyReference(options)
  t.is(dryRun.added, 3)
  t.is((await loadAgencyReferences(prisma, 2026, [zone.id])).byDebtor.size, 0)
  t.is((await importAgencyReference({...options, apply: true})).added, 3)
  const external = {...parseAgencyReference(options.workbook).records[0], debtorNumber: '00009999Z', zoneId: outside.id, year: 2026}
  await prisma.annualAgencyReference.create({data: external})
  const scopedRefs = await loadAgencyReferences(prisma, 2026, [zone.id])
  t.false(scopedRefs.byDebtor.has(external.debtorNumber))
  t.true(hasUnrepresentedAgencyDebtor(scopedRefs, scopedRefs.byDebtor.get('00001234Z'), ['00001234Z']))
  const replay = await importAgencyReference({...options, apply: true})
  t.deepEqual([replay.added, replay.updated, replay.removed], [0, 0, 0])
  t.is((await loadAgencyReferences(prisma, 2026, [zone.id])).byDebtor.get('00001234Z').length, 2)
  t.is((await loadAgencyReferences(prisma, 2025, [zone.id])).byDebtor.size, 0)
  await importAgencyReference({...options, year: 2025, apply: true})
  options.workbook.getWorksheet('Liste compteurs OUGC').spliceRows(3, 1)
  t.is((await importAgencyReference({...options, apply: true})).removed, 1)
  t.is((await loadAgencyReferences(prisma, 2026, [zone.id])).byDebtor.get('00001234Z').length, 1)
  t.is((await loadAgencyReferences(prisma, 2025, [zone.id])).byDebtor.get('00001234Z').length, 2)
  options.workbook.getWorksheet('Liste compteurs OUGC').getCell('A2').value = null
  await t.throwsAsync(() => importAgencyReference({...options, apply: true}), {message: /Identifiant manquant/})
  t.is((await loadAgencyReferences(prisma, 2026, [zone.id])).byDebtor.size, 2)
})
test.after.always(async () => { await prisma.$disconnect(); await globalThis.pgPool?.end() })
