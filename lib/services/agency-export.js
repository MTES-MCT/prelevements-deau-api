import {open} from 'node:fs/promises'
import {finished} from 'node:stream/promises'
import ExcelJS from 'exceljs'
import {getAgencyExportRows} from './agency-export-data.js'

const sheets = [
  {name: 'Préleveurs', key: 'preleveurs', columns: [
    ['id', 'ID du préleveur', 38, 'Identifiant du préleveur dans Partageons l’eau.'],
    ['debtorNumber', 'Numéro de redevable Agence', 30, 'Numéro qui identifie le préleveur auprès de l’Agence de l’eau. Un redevable peut avoir plusieurs dossiers.'],
    ['dossierNumbers', 'Numéro(s) de dossier Agence', 36, 'Dossiers du préleveur retrouvés dans le référentiel de l’Agence pour la campagne et les zones sélectionnées.'],
    ['name', 'Nom du préleveur', 35, 'Raison sociale du préleveur ou, à défaut, prénom et nom enregistrés dans Partageons l’eau.'],
    ['siret', 'SIRET', 19, 'Identifiant à 14 chiffres de l’établissement du préleveur.']
  ]},
  {name: 'Compteurs', key: 'compteurs', columns: [
    ['meterId', 'ID du compteur', 38, 'Identifiant du compteur physique dans Partageons l’eau. Un compteur partagé figure sur une seule ligne.'],
    ['countingCodes', 'Code de comptage', 30, 'Codes de comptage associés au compteur. Les codes Agence connus figurent en premier, suivis des codes des exploitations enregistrés dans PE. Chaque code apparaît une seule fois.'],
    ['serialNumber', 'Numéro de série du compteur', 31, 'Numéro inscrit sur l’appareil et enregistré dans Partageons l’eau.'],
    ['debtorNumbers', 'Numéro(s) de redevable Agence', 37, 'Numéros des préleveurs rattachés à ce compteur dans les zones sélectionnées. Voir l’onglet Préleveurs.'],
    ['dossierNumbers', 'Numéro(s) de dossier Agence', 40, 'Dossiers que le référentiel annuel de l’Agence relie à ce compteur et aux redevables concernés.'],
    ['shared', 'Compteur partagé (O/N)', 24, 'O signifie que le compteur est partagé. N indique un seul bénéficiaire établi pour toute la campagne. Une cellule vide indique que le partage reste à vérifier.'],
    ['coefficient', 'Coefficient des index exportés en m³', 27, 'Les index sont déjà convertis en mètres cubes. Le coefficient vaut 1 dès qu’au moins un index figure sur la ligne.'],
    ['startDate', 'Date de début', 17, 'Premier jour de la campagne, le 1er novembre de l’année précédente.'],
    ['startIndex', 'Index de début (m³)', 23, 'Index en mètres cubes le jour de l’ouverture. Pour la télérelève, PE prend le premier relevé de cette journée, en heure de Paris.'],
    ['endDate', 'Date de fin', 17, 'Dernier jour de la campagne, le 31 octobre de l’année sélectionnée.'],
    ['endIndex', 'Index de fin (m³)', 23, 'Index en mètres cubes le jour de la clôture. Pour la télérelève, PE prend le dernier relevé de cette journée, en heure de Paris.'],
    ['volume', 'Volume de campagne (m³)', 27, 'Écart entre les deux index lorsque les relevés le permettent. En cas de partage hors périmètre, seules les parts publiées des bénéficiaires autorisés peuvent figurer ici.']
  ]},
  {name: 'Points de prélèvement', key: 'points', columns: [
    ['id', 'ID du point', 38, 'Identifiant du point de prélèvement dans Partageons l’eau.'],
    ['agencyPointCode', 'Identifiant du point Agence', 29, 'Référence du point de prélèvement auprès de l’Agence de l’eau, enregistrée sur la fiche du point.'],
    ['name', 'Nom du point', 36, 'Nom du lieu de prélèvement dans Partageons l’eau.'],
    ['commune', 'Commune', 28, 'Nom de la commune où se situe le point de prélèvement.'],
    ['insee', 'Code INSEE', 16, 'Code officiel attribué par l’Insee à la commune du point de prélèvement.'],
    ['meterIds', 'ID des compteurs associés', 42, 'Identifiants des compteurs liés à ce point pendant la campagne. Chacun correspond à la colonne « ID du compteur » de l’onglet Compteurs.']
  ]},
  {name: 'Répartitions', key: 'allocations', columns: [
    ['meterId', 'ID du compteur', 38, 'Identifiant à retrouver dans l’onglet Compteurs.'],
    ['debtorNumber', 'Numéro de redevable Agence', 30, 'Identifiant du bénéficiaire de la part, à retrouver dans l’onglet Préleveurs.'],
    ['percentage', 'Part', 16, 'Pourcentage du volume attribué à ce redevable pendant la période indiquée. Seules les parts validées sont affichées.'],
    ['startDate', 'Début dans la campagne', 26, 'Premier jour de la campagne couvert par cette part.'],
    ['endDate', 'Fin dans la campagne', 26, 'Dernier jour couvert dans cet export, au plus tard le 31 octobre. La clé peut continuer sur la campagne suivante.'],
    ['validityEndDate', 'Fin de validité connue', 26, 'Dernier jour de validité de cette part lorsqu’il est connu dans PE. Une cellule vide indique qu’aucune fin n’est établie. Si la part change en cours de journée, les deux périodes peuvent inclure ce jour.']
  ]}
]

const glossarySheet = {name: 'Lexique', key: 'glossary', columns: [
  ['sheet', 'Onglet', 24], ['term', 'Terme ou colonne', 43], ['definition', 'Définition', 82]
]}
const glossary = [
  {sheet: 'Tout le classeur', term: 'Année de campagne', definition: 'Année de fin de la campagne. Par exemple, la campagne 2026 va du 1er novembre 2025 au 31 octobre 2026 inclus.'},
  {sheet: 'Tout le classeur', term: 'm³', definition: 'Mètre cube. Un mètre cube représente 1 000 litres.'},
  {sheet: 'Tout le classeur', term: 'Cellule vide', definition: 'L’information manque, reste à vérifier ou se trouve hors du périmètre de l’export. Un volume connu et nul est affiché avec le chiffre 0.'},
  ...sheets.flatMap(({name, columns}) => columns.map(([, term, , definition]) => ({sheet: name, term, definition})))
]

export const agencyExportGlossary = Object.entries(Object.groupBy(glossary, row => row.sheet))
  .map(([name, rows]) => ({name, fields: rows.map(({term, definition}) => ({name: term, description: definition}))}))

const dateColumns = new Set(['startDate', 'endDate', 'validityEndDate'])

function cellValue(record, key) {
  if (key === 'coefficient') return record.startIndex != null || record.endIndex != null ? 1 : null
  if (key === 'countingCodes') {
    const codes = new Set([record.countingCodes, record.exploitationCountingCodes].flat().filter(Boolean))
    return [...codes].join(' ; ') || null
  }
  const value = record[key]
  if (value == null || value === '') return null
  if (key === 'percentage') return value / 100
  if (key === 'shared') return value ? 'O' : 'N'
  if (dateColumns.has(key)) return new Date(value + 'T00:00:00Z')
  if (Array.isArray(value)) return value.join(' ; ')
  return value
}

function addAgencySheets(workbook, rows) {
  for (const {key, name, columns} of [...sheets, glossarySheet]) {
    if (rows[key].length > 1048575) throw new Error('Cet export dépasse la capacité d’une feuille Excel. Réduisez les zones sélectionnées.')
    const sheet = workbook.addWorksheet(name, {views: [{state: 'frozen', ySplit: 1}]})
    sheet.columns = columns.map(([id, , width]) => ({key: id, width}))
    sheet.autoFilter = {from: {row: 1, column: 1}, to: {row: rows[key].length + 1, column: columns.length}}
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
        if (dateColumns.has(key)) cell.numFmt = 'dd/mm/yyyy'
        else if (key === 'percentage') cell.numFmt = Number.isInteger(record.percentage) ? '0%' : '0.0###%'
        else if (typeof cell.value === 'string') cell.numFmt = '@'
        if (key === 'definition') cell.alignment = {wrapText: true, vertical: 'top'}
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
    const allocations = rows.compteurs.flatMap(({meterId, allocations = []}) =>
      allocations.map(share => ({meterId, ...share})))
    addAgencySheets(workbook, {...rows, allocations, glossary})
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
