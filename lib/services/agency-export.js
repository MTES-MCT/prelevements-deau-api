import {open} from 'node:fs/promises'
import {finished} from 'node:stream/promises'
import ExcelJS from 'exceljs'
import {getAgencyExportRows} from './agency-export-data.js'

const sheets = [
  {name: 'Préleveurs', key: 'preleveurs', columns: [
    ['id', 'ID du préleveur (PE)', 42, 'Identifiant du préleveur dans Partageons l’eau.'],
    ['debtorNumber', 'Numéro de redevable Agence', 30, 'Numéro qui identifie le préleveur auprès de l’Agence de l’eau. Un redevable peut avoir plusieurs dossiers.'],
    ['dossierNumbers', 'Numéro(s) de dossier Agence', 36, 'Dossiers du préleveur retrouvés dans le référentiel de l’Agence pour la campagne et les zones sélectionnées.'],
    ['name', 'Nom du préleveur', 35, 'Raison sociale du préleveur ou, à défaut, prénom et nom enregistrés dans Partageons l’eau.'],
    ['siret', 'SIRET', 19, 'Identifiant à 14 chiffres de l’établissement du préleveur.']
  ]},
  {name: 'Compteurs', key: 'compteurs', columns: [
    ['meterId', 'ID du compteur (PE)', 42, 'Identifiant du compteur physique dans Partageons l’eau. Un compteur partagé figure sur une seule ligne.'],
    ['countingCodes', 'Code de comptage', 30, 'Un compteur peut desservir plusieurs exploitations. Les codes connus de l’Agence figurent en premier, suivis des codes des exploitations dans PE, sans doublon.'],
    ['serialNumber', 'Numéro de série du compteur', 31, 'Numéro inscrit sur l’appareil et enregistré dans Partageons l’eau.'],
    ['debtorNumbers', 'Numéro(s) de redevable Agence', 37, 'Numéros des préleveurs rattachés à ce compteur dans les zones sélectionnées. Voir l’onglet Préleveurs.'],
    ['dossierNumbers', 'Numéro(s) de dossier Agence', 40, 'Dossiers que le référentiel annuel de l’Agence relie à ce compteur et aux redevables concernés.'],
    ['shared', 'Compteur partagé (O/N)', 24, 'O signifie que le compteur est partagé. N indique un seul bénéficiaire établi pour toute la campagne. Une cellule vide indique que le partage reste à vérifier.'],
    ['coefficient', 'Coefficient de lecture des index', 27, 'Les index sont déjà convertis en mètres cubes. Le coefficient vaut 1 dès qu’au moins un index figure sur la ligne.'],
    ['startDate', 'Début de campagne', 21, 'Premier jour de la campagne, le 1er novembre de l’année précédente.'],
    ['startIndex', 'Index de début (m³)', 23, 'Index du 1er novembre. En télérelève, PE prend le premier relevé de la journée, en heure de Paris. Pour le Dropt en 2026, le relevé de la veille fourni par l’OUGC peut compléter un index manquant.'],
    ['endDate', 'Fin de campagne', 21, 'Dernier jour de la campagne, le 31 octobre de l’année sélectionnée.'],
    ['endIndex', 'Index de fin (m³)', 23, 'Index en mètres cubes le jour de la clôture. Pour la télérelève, PE prend le dernier relevé de cette journée, en heure de Paris.'],
    ['volume', 'Volume de campagne (m³)', 27, 'Écart entre les deux index lorsque les relevés le permettent. En cas de partage hors périmètre, seules les parts publiées des bénéficiaires autorisés peuvent figurer ici.'],
    ['sirets', 'SIRET des préleveurs', 35, 'SIRET des établissements rattachés au compteur dans les zones sélectionnées. L’onglet Préleveurs permet de retrouver le redevable associé à chaque SIRET.'],
    ['startIndexDate', 'Date du relevé de début', 23, 'Date du relevé utilisé pour l’index de début. Elle peut précéder d’un jour le début de la campagne si le relevé provient du fichier de l’OUGC.'],
    ['startSource', 'Source de l’index de début', 27, 'Origine du relevé de début. Le fichier OUGC fournit certains index du 31 octobre 2025 pour le Dropt.'],
    ['endSource', 'Source de l’index de fin', 27, 'Origine du relevé de fin. Si plusieurs sources confirment la même valeur, elles peuvent être indiquées ensemble.'],
    ['changeReason', 'Changement de compteur', 48, 'Motif saisi par le préleveur pour ce compteur, avec le nouveau numéro de série s’il l’a précisé.'],
    ['shortRemark', 'Remarque', 36, 'Signale notamment une télérelève incomplète, des index contradictoires ou une répartition à vérifier.']
  ]},
  {name: 'Points de prélèvement', key: 'points', columns: [
    ['id', 'ID du point (PE)', 42, 'Identifiant du point de prélèvement dans Partageons l’eau.'],
    ['agencyPointCode', 'Identifiant du point Agence', 29, 'Référence du point de prélèvement auprès de l’Agence de l’eau, enregistrée sur la fiche du point.'],
    ['name', 'Nom du point', 36, 'Nom du lieu de prélèvement dans Partageons l’eau.'],
    ['commune', 'Commune', 28, 'Nom de la commune où se situe le point de prélèvement.'],
    ['insee', 'Code INSEE', 16, 'Code officiel attribué par l’Insee à la commune du point de prélèvement.'],
    ['countingCodes', 'Code de comptage', 30, 'Codes de l’Agence ou des exploitations de PE associés à ce point pendant la campagne. Un même code peut concerner plusieurs compteurs.'],
    ['meterIds', 'ID des compteurs (PE)', 42, 'Identifiants des compteurs liés à ce point pendant la campagne. Chacun correspond à la colonne « ID du compteur (PE) » de l’onglet Compteurs.'],
    ['sirets', 'SIRET des préleveurs', 35, 'Établissements qui exploitent ce point pendant la campagne.'],
    ['origin', 'Origine prélèvement / rejet', 30, 'Origine de l’eau indiquée sur la fiche du point, par exemple un cours d’eau ou une nappe.'],
    ['codeBSS', 'Code BSS', 24, 'Identifiant de l’ouvrage dans la Banque du sous-sol.'],
    ['codeOPR', 'Code OPR', 24, 'Code de l’ouvrage de prélèvement enregistré sur la fiche du point.'],
    ['usages', 'Usage SANDRE', 30, 'Usages associés au point pendant la campagne. Les sous-usages sont regroupés par usage.'],
    ['x', 'X', 18, 'Abscisse en mètres en Lambert-93 ou longitude en degrés en WGS84.'],
    ['y', 'Y', 18, 'Ordonnée en mètres en Lambert-93 ou latitude en degrés en WGS84.'],
    ['coordinateSystem', 'Système de coordonnées', 26, 'Lambert-93 (EPSG:2154) en métropole et WGS84 (EPSG:4326) en outre-mer.']
  ]},
  {name: 'Répartitions', key: 'allocations', columns: [
    ['countingCodes', 'Code de comptage', 30, 'Codes de l’Agence ou des exploitations de PE associés au compteur pour ce redevable pendant cette période.'],
    ['debtorNumber', 'Numéro de redevable Agence', 30, 'Identifiant du bénéficiaire de la part, à retrouver dans l’onglet Préleveurs.'],
    ['percentage', 'Part', 16, 'Pourcentage du volume attribué à ce redevable pendant la période indiquée. Seules les parts validées sont affichées.'],
    ['startDate', 'Début dans la campagne', 26, 'Premier jour de la campagne couvert par cette part.'],
    ['endDate', 'Fin dans la campagne', 26, 'Dernier jour couvert dans cet export, au plus tard le 31 octobre. La clé peut continuer sur la campagne suivante.'],
    ['validityEndDate', 'Date de fin de la clé de répartition', 29, 'Dernier jour d’application de cette part, même après le 31 octobre. La cellule reste vide si la date est inconnue. Si la part change en cours de journée, les deux périodes peuvent inclure ce jour.'],
    ['meterId', 'ID du compteur (PE)', 42, 'Identifiant qui permet de retrouver le compteur dans l’onglet Compteurs, même si plusieurs compteurs ont le même code de comptage.']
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

const dateColumns = new Set(['startDate', 'endDate', 'validityEndDate', 'startIndexDate'])
const relatedIndex = new Map([['startIndexDate', 'startIndex'], ['startSource', 'startIndex'], ['endSource', 'endIndex']])

function cellValue(record, key) {
  if (key === 'coefficient') return record.startIndex != null || record.endIndex != null ? 1 : null
  if (key === 'countingCodes') {
    const codes = new Set([record.countingCodes, record.exploitationCountingCodes].flat().filter(Boolean))
    return [...codes].join(' ; ') || null
  }
  if (relatedIndex.has(key) && record[relatedIndex.get(key)] == null) return null
  const value = key === 'startIndexDate' ? record.startIndexDate ?? record.startDate : record[key]
  if (value == null || value === '') return null
  if (key === 'percentage') return value / 100
  if (key === 'shared') return value ? 'O' : 'N'
  if (dateColumns.has(key)) return new Date(value + 'T00:00:00Z')
  if (Array.isArray(value)) return value.join(' ; ') || null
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
        else if (key === 'x' || key === 'y') cell.numFmt = record.coordinateSystem?.startsWith('Lambert') ? '0.00' : '0.000000'
        else if (key === 'percentage') cell.numFmt = Number.isInteger(record.percentage) ? '0%' : '0.0###%'
        else if (typeof cell.value === 'string') {
          cell.numFmt = '@'
          cell.alignment = {wrapText: true, vertical: 'top'}
        }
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

export async function buildAgencyExport({client, zoneIds, year, onlyWithAgencyPointId = false, filename}) {
  const rows = await getAgencyExportRows({client, zoneIds, year, onlyWithAgencyPointId})
  return writeAgencyWorkbook({filename, rows})
}
