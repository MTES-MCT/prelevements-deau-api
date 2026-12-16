import {parseArgs} from 'node:util'
import {pathToFileURL} from 'node:url'
import process from 'node:process'
import ExcelJS from 'exceljs'
import {Prisma} from '@prisma/client'

const debtor = 'Numéro Redevable'
const dossier = 'Numéro Dossier'
const counting = 'Numéro du compteur'
const point = 'Numéro du point de prélèvement'
const serial = 'Numéro Constructeur'

function text(cell) {
  if (cell.type === ExcelJS.ValueType.Number && /^0+$/.test(cell.numFmt || '')) {
    return String(cell.value).padStart(cell.numFmt.length, '0')
  }
  return cell.text.trim()
}

function readTable(workbook, name, columns, optional = []) {
  const sheet = workbook.getWorksheet(name)
  if (!sheet) throw new Error(`Onglet absent : ${name}.`)
  const positions = new Map()
  const records = []
  sheet.eachRow(row => {
    if (!positions.size) {
      const header = new Map()
      row.eachCell((cell, index) => header.set(text(cell), index))
      if (columns.every(label => header.has(label))) {
        for (const label of [...columns, ...optional]) {
          if (header.has(label)) positions.set(label, header.get(label))
        }
      }
      return
    }
    const record = Object.fromEntries([...positions].map(([label, index]) => [label, text(row.getCell(index))]))
    if (Object.values(record).every(value => !value)) return
    if (!record[debtor] || !record[dossier] || !record[counting]) {
      throw new Error(`Identifiant manquant dans ${name}, ligne ${row.number}.`)
    }
    records.push(record)
  })
  if (!positions.size || !records.length) throw new Error(`En-tête absent ou tableau vide : ${name}.`)
  return records
}

function identity(row) {
  return JSON.stringify([row[dossier], row[debtor], row[counting]])
}

export function parseAgencyReference(workbook) {
  const points = readTable(workbook, 'Points de prélèvements', [dossier, debtor, counting, point])
  const meters = readTable(workbook, 'Liste compteurs OUGC', [dossier, debtor, counting, serial,
    'Lib. Type Compteur', 'Forfait Mesure', 'Partagé (O/N)'], ['SIRET'])
  const pointsByMeter = Map.groupBy(points, identity)
  const meterKeys = new Set(meters.map(identity))
  const records = new Map()
  for (const meter of meters) {
    const kind = meter['Lib. Type Compteur'].toLocaleLowerCase('fr').normalize('NFD').replaceAll(/\p{M}/gu, '')
    let meterType = 'unknown'
    if (kind === 'volumetrique') meterType = 'volumetric'
    if (['horaire', 'electrique'].includes(kind)) meterType = 'non-volumetric'
    const share = meter['Partagé (O/N)'].toUpperCase()
    const pointCodes = (pointsByMeter.get(identity(meter)) || []).map(row => row[point])
    for (const pointCode of new Set(pointCodes.length ? pointCodes : [''])) {
      const row = {dossierNumber: meter[dossier], debtorNumber: meter[debtor], countingCode: meter[counting],
        serialNumber: meter[serial], pointCode, meterType, siret: /^\d{14}$/.test(meter.SIRET || '') ? meter.SIRET : null,
        flatRate: meter['Forfait Mesure'].toLowerCase() === 'forfait',
        shared: {O: true, N: false}[share] ?? null}
      const key = JSON.stringify([identity(meter), row.serialNumber, pointCode])
      const previous = records.get(key)
      if (previous && JSON.stringify(previous) !== JSON.stringify(row)) {
        throw new Error('Deux lignes du référentiel comportent des informations contradictoires pour la même affectation.')
      }
      records.set(key, row)
    }
  }
  return {records: [...records.values()], meterRows: meters.length, pointOnlyRows: points.filter(row => !meterKeys.has(identity(row))).length}
}

const referenceIdentity = row => JSON.stringify([row.debtorNumber, row.dossierNumber, row.countingCode, row.serialNumber, row.pointCode])

export async function importAgencyReference({client, zoneId, year, workbook, apply = false}) {
  if (!Number.isInteger(year) || year < 1900 || year > 9999) throw new Error('Année de campagne invalide.')
  const {records, meterRows, pointOnlyRows} = parseAgencyReference(workbook)
  return client.$transaction(async tx => {
    // Serialize replacements for this zone/year. All eligible rows are swapped atomically.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'annual-agency-reference:' + zoneId + ':' + year}, 0))`
    await tx.zone.findUniqueOrThrow({where: {id: zoneId}, select: {id: true}})
    const where = {zoneId, year}
    const existing = await tx.annualAgencyReference.findMany({where})
    const before = new Map(existing.map(row => [referenceIdentity(row), row]))
    let added = 0
    let updated = 0
    for (const row of records) {
      const previous = before.get(referenceIdentity(row))
      if (!previous) added++
      else if (['meterType', 'shared', 'flatRate', 'siret'].some(key => row[key] !== previous[key])) updated++
      before.delete(referenceIdentity(row))
    }
    const removed = before.size
    if (apply && (added || updated || removed)) {
      await tx.annualAgencyReference.deleteMany({where})
      await tx.annualAgencyReference.createMany({data: records.map(record => ({...record, ...where}))})
    }
    return {year, meterRows, references: records.length, pointOnlyRows, added, updated, removed, apply}
  }, {isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 60000})
}

async function main() {
  const {values} = parseArgs({options: {file: {type: 'string'}, zone: {type: 'string'}, year: {type: 'string'}, apply: {type: 'boolean'}}})
  if (!values.file || !values.zone || !/^\d{4}$/.test(values.year || '')) {
    throw new Error('Options requises : --file classeur.xlsx --zone UUID --year AAAA ; simulation par défaut, --apply pour appliquer.')
  }
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.readFile(values.file)
  const {prisma, pgPool} = await import('../../db/prisma.js')
  try {
    console.log(JSON.stringify(await importAgencyReference({client: prisma, zoneId: values.zone, year: Number(values.year), workbook, apply: values.apply})))
  } finally {
    await prisma.$disconnect()
    await pgPool.end()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
