import {open} from 'node:fs/promises'
import {finished} from 'node:stream/promises'
import ExcelJS from 'exceljs'
import {getAgencyExportRows} from './agency-export-data.js'

const sheets = [
  {name: 'Préleveurs', key: 'preleveurs', columns: [
    ['id', 'ID du préleveur', 38], ['debtorNumber', 'Numéro de redevable Agence', 30],
    ['dossierNumbers', 'Numéro(s) de dossier Agence', 36], ['name', 'Nom du préleveur', 35], ['siret', 'SIRET', 19]
  ]},
  {name: 'Compteurs', key: 'compteurs', columns: [
    ['meterId', 'ID du compteur', 38], ['countingCodes', 'Code(s) de comptage Agence', 30],
    ['serialNumber', 'Numéro de série du compteur', 31], ['debtorNumbers', 'Numéro(s) de redevable Agence', 37],
    ['dossierNumbers', 'Numéro(s) de dossier Agence', 40], ['shared', 'Compteur partagé (O/N)', 24],
    ['allocationKey', 'Clé de répartition par redevable', 60], ['coefficient', 'Coefficient des index exportés en m³', 27],
    ['startDate', 'Date de début', 17], ['startIndex', 'Index de début (m³)', 23],
    ['endDate', 'Date de fin', 17], ['endIndex', 'Index de fin (m³)', 23],
    ['volume', 'Volume de campagne (m³)', 27], ['remark', 'Remarque compteur', 70]
  ]},
  {name: 'Points de prélèvement', key: 'points', columns: [
    ['id', 'ID du point', 38], ['agencyPointCode', 'Identifiant du point Agence', 29], ['name', 'Nom du point', 36],
    ['commune', 'Commune', 28], ['insee', 'Code INSEE', 16], ['meterIds', 'ID des compteurs associés', 42]
  ]}
]

function cellValue(record, key) {
  if (key === 'coefficient') return record.startIndex != null || record.endIndex != null ? 1 : null
  const value = record[key]
  if (value == null || value === '') return null
  if (key === 'shared') return value ? 'O' : 'N'
  if (key === 'startDate' || key === 'endDate') return new Date(value + 'T00:00:00Z')
  if (Array.isArray(value)) return value.join(' ; ')
  return value
}

function addAgencySheets(workbook, rows) {
  for (const {key, name, columns} of sheets) {
    if (rows[key].length > 1048575) throw new Error('Cet export dépasse la capacité d’une feuille Excel. Réduisez les zones sélectionnées.')
    const sheet = workbook.addWorksheet(name, {views: [{state: 'frozen', ySplit: 1}]})
    sheet.columns = columns.map(([id, , width]) => ({key: id, width}))
    sheet.autoFilter = {from: {row: 1, column: 1}, to: {row: 1, column: columns.length}}
    const header = sheet.addRow(columns.map(([, title]) => title))
    header.height = 34
    header.eachCell(cell => {
      cell.font = {name: 'Calibri', size: 11, bold: true, color: {argb: 'FFFFFFFF'}}
      cell.fill = {type: 'pattern', pattern: 'solid', fgColor: {argb: 'FF183F53'}}
      cell.alignment = {vertical: 'middle', wrapText: true}
    })
    header.commit()
    for (const record of rows[key]) {
      const row = sheet.addRow(columns.map(([key]) => cellValue(record, key)))
      for (const [index, [key]] of columns.entries()) {
        const cell = row.getCell(index + 1)
        if (key === 'startDate' || key === 'endDate') cell.numFmt = 'dd/mm/yyyy'
        else if (typeof cell.value === 'string') cell.numFmt = '@'
        if (key === 'remark' || key === 'allocationKey') cell.alignment = {wrapText: true, vertical: 'top'}
      }
      row.commit()
    }
    sheet.commit()
  }
}

export async function writeAgencyWorkbook({filename, rows}) {
  const file = await open(filename, 'w', 0o600)
  const stream = file.createWriteStream()
  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({stream, useStyles: true})
  workbook.creator = 'Partageons l’eau'
  try {
    addAgencySheets(workbook, rows)
    await Promise.all([finished(stream), workbook.commit()])
    return rows.compteurs.length
  } finally {
    stream.destroy()
    await file.close()
  }
}

export async function buildAgencyExport({client, zoneIds, year, filename}) {
  const rows = await getAgencyExportRows({client, zoneIds, year})
  return writeAgencyWorkbook({filename, rows})
}
