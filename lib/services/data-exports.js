/* eslint-disable no-await-in-loop -- Export cursors, committed rows and file writes are deliberately sequential and bounded. */
import {NATIVE_TIME_ZONE, isNativeTemporal, nativeDateTimeParts} from '../util/native-temporal.js'
import {randomUUID} from 'node:crypto'
import {Buffer} from 'node:buffer'
import {createReadStream, createWriteStream} from 'node:fs'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {setImmediate} from 'node:timers/promises'

import {Prisma} from '@prisma/client'
import ExcelJS from 'exceljs'
import pg from 'pg'

import {prisma, pgPool} from '../../db/prisma.js'
import {POINT_ORIGIN_LABELS} from '../constants/point-origins.js'
import {NON_REJECTED_CHUNK_INSTRUCTION_STATUSES} from '../constants/chunk-statuses.js'
import {parametersConfig} from '../parameters-config.js'
import {
  LEGACY_METRIC_TYPE_CODES,
  getCompatibleMetricTypeCodes,
  normalizeMetricTypeCode
} from '../constants/metric-type-codes.js'
import createStorageClient from '../util/s3.js'
import {
  getAccessibleSandreZones,
  getSandreZoneFilterSql,
  toSandreZoneOption
} from './sandre-alert-zone-query.js'
import {getCurrentAgencyCampaignYear} from '../util/agency-campaign-year.js'
import {agencyExportGlossary, buildAgencyExport} from './agency-export.js'
import {buildAgencyYearsQuery} from './agency-export-years.js'
import {getPermissionZoneIdsForUser} from './zone-permissions.js'
import {CHUNK_VALUE_SUMMARY_VERSION} from './chunk-value-summaries.js'

export const DATA_EXPORTS_BUCKET = 'exports'
export const MAX_NATIVE_EXPORT_VALUES = 100_000
const EXPORT_BATCH_SIZE = 500
const MAX_EXCEL_DATA_ROWS = 1_048_575

const XLSX_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

const WATER_BODY_TYPE_LABELS = {
  SUPERFICIELLE: 'Eau superficielle',
  SOUTERRAIN: 'Eau souterraine',
  TRANSITION: 'Eau de transition'
}

const DATA_KIND_LABELS = {
  DECLARED: 'Donnée brute',
  COMPUTED: 'Donnée inférée'
}

const POINT_FLOW_TYPE_LABELS = {
  PRELEVEMENT: 'Prélèvement',
  REJET: 'Rejet'
}

const POINT_WITHDRAWAL_TYPE_LABELS = {
  LITTORAL: 'Littoral',
  CONTINENTAL: 'Continental',
  SOUTERRAIN: 'Souterrain',
  STOCKAGE: 'Stockage'
}

const CUMULATIVE_METRIC_TYPE_CODES = Object.entries(parametersConfig)
  .filter(([, config]) => config.valueType === 'cumulative')
  .flatMap(([metricTypeCode]) => getCompatibleMetricTypeCodes(metricTypeCode))

const EXPORT_HEADERS = [
  {key: 'pointPrelevementId', label: 'ID du point', description: 'Identifiant du point dans Partageons l’eau.'},
  {key: 'pointPrelevementNom', label: 'Nom du point', description: 'Nom du point dans Partageons l’eau.'},
  {key: 'fonctionPoint', label: 'Type de point', description: 'Sens de la mesure. La valeur concerne un prélèvement ou un rejet.'},
  {key: 'originePoint', label: 'Origine prélèvement / rejet', description: 'Origine de l’eau associée au point, par exemple une nappe, un cours d’eau ou un plan d’eau.'},
  {key: 'typePrelevementRejet', label: 'Type prélèvement / rejet', description: 'Catégorie du point, par exemple un prélèvement souterrain ou en stockage.'},
  {key: 'commune', label: 'Commune', description: 'Nom de la commune où se situe le point.'},
  {key: 'codeCommune', label: 'Code commune', description: 'Code Insee de la commune du point.'},
  {key: 'codeBss', label: 'Code BSS', description: 'Identifiant de l’ouvrage dans la Banque du sous-sol (BSS).'},
  {key: 'codeOpr', label: 'Code OPR', description: 'Code de l’ouvrage de prélèvement enregistré sur la fiche du point.'},
  {key: 'typeMilieu', label: 'Type de milieu', description: 'Milieu associé au point. Il peut s’agir d’une eau superficielle, souterraine ou de transition.'},
  {key: 'zre', label: 'ZRE', description: 'Situation du point au regard des zones de répartition des eaux. Les valeurs possibles sont « Oui », « Non » et « Non renseigné ».'},
  {key: 'usageCode', label: 'Code usage SANDRE', description: 'Code de l’usage principal de l’eau dans le référentiel SANDRE.'},
  {key: 'usageLibelle', label: 'Usage SANDRE', description: 'Libellé de cet usage dans le référentiel SANDRE.'},
  {key: 'sousUsageCode', label: 'Code sous-usage SANDRE', description: 'Code du sous-usage SANDRE lorsque la mesure précise un sous-usage.'},
  {key: 'sousUsageLibelle', label: 'Sous-usage SANDRE', description: 'Libellé du sous-usage SANDRE associé à la mesure.'},
  {key: 'preleveurId', label: 'ID du préleveur', description: 'Identifiant du préleveur auquel la mesure est rattachée dans Partageons l’eau.'},
  {key: 'preleveurNom', label: 'Nom du préleveur', description: 'Raison sociale ou nom du préleveur. À défaut, le fichier reprend son adresse électronique.'},
  {key: 'preleveurEmail', label: 'Email du préleveur', description: 'Adresse électronique du compte du préleveur.'},
  {key: 'exploitationId', label: 'ID de l’exploitation', description: 'Identifiant du lien entre le préleveur et le point auquel la mesure est rattachée.'},
  {key: 'countingCode', label: 'Code comptage', description: 'Code de comptage de l’exploitation, lorsqu’il est renseigné.'},
  {key: 'collecteurId', label: 'ID du collecteur', description: 'Identifiant de l’organisme collecteur lorsqu’il a transmis la donnée.'},
  {key: 'collecteurNom', label: 'Nom du collecteur', description: 'Raison sociale ou nom du collecteur. À défaut, le fichier reprend son adresse électronique.'},
  {key: 'collecteurEmail', label: 'Email du collecteur', description: 'Adresse électronique du compte collecteur.'},
  {key: 'compteurId', label: 'ID du compteur', description: 'Identifiant du compteur dans Partageons l’eau.'},
  {key: 'numeroCompteur', label: 'Numéro du compteur', description: 'Numéro de série enregistré pour le compteur.'},
  {key: 'identifiantCompteur', label: 'Identifiant du compteur', description: 'Référence complémentaire enregistrée pour le compteur.'},
  {key: 'donneeTelerelevee', label: 'Donnée télérelevée', description: '« Oui » indique une donnée issue de la télérelève, y compris un volume calculé à partir d’index télérelevés.'},
  {key: 'typeDonnee', label: 'Type de mesure', description: 'Grandeur mesurée, par exemple un index, un volume ou un débit.'},
  {key: 'unite', label: 'Unité', description: 'Unité de la valeur, par exemple m³ pour un volume.'},
  {key: 'dateMesure', label: 'Date de mesure', description: 'Date d’une mesure ponctuelle. Le fuseau applicable est précisé dans la colonne « Fuseau horaire ».'},
  {key: 'heureMesure', label: 'Heure de mesure', description: 'Heure d’une mesure ponctuelle, lorsqu’elle figure dans le fichier.'},
  {key: 'dateHeureMesure', label: 'DateHeure de mesure', description: 'Date et heure d’une mesure ponctuelle, réunies dans une même cellule.'},
  {key: 'dateDebutPeriode', label: 'Date de début de période', description: 'Premier jour de la période couverte par la valeur.'},
  {key: 'heureDebutPeriode', label: 'Heure de début de période', description: 'Heure de début de la période, lorsqu’elle figure dans le fichier.'},
  {key: 'dateHeureDebutPeriode', label: 'DateHeure de début de période', description: 'Date et heure de début de la période, réunies dans une même cellule.'},
  {key: 'dateFinPeriode', label: 'Date de fin de période', description: 'Date de fin de la période. Pour une période calendaire classique d’un jour ou plus, le fichier affiche le dernier jour inclus.'},
  {key: 'heureFinPeriode', label: 'Heure de fin de période', description: 'Heure de fin de la période, lorsqu’elle figure dans le fichier.'},
  {key: 'dateHeureFinPeriode', label: 'DateHeure de fin de période', description: 'Date et heure de fin de la période, réunies dans une même cellule.'},
  {key: 'valeur', label: 'Valeur', description: 'Résultat de la mesure ou du calcul, exprimé dans l’unité de la ligne.'},
  {key: 'remarque', label: 'Remarque', description: 'Précision associée à la valeur dans la source.'},
  {key: 'frequence', label: 'Fréquence', description: 'Pas de temps de la donnée source, par exemple un jour ou un intervalle irrégulier.'},
  {key: 'typeValeur', label: 'Type de valeur', description: 'Nature de la valeur dans le temps, par exemple une mesure ponctuelle, un cumul sur une période ou une moyenne.'},
  {key: 'origineDonnee', label: 'Origine de la donnée', description: 'Indique si la donnée est brute, inférée ou calculée à partir des index du compteur.'},
  {key: 'fuseauHoraire', label: 'Fuseau horaire', description: 'Fuseau des dates et heures affichées. « Europe/Paris » et « Indian/Reunion » indiquent une heure locale. Une cellule vide correspond aux dates et heures exprimées en UTC.'},
  {key: 'borneFinExclusive', label: 'Borne de fin exclusive', description: '« Oui » indique que l’instant de fin affiché est exclu de la période. Cette indication est renseignée pour les intervalles des déclarations natives de La Réunion.'},
  {key: 'statutVerification', label: 'Vérification de la déclaration', description: 'Non vérifié, À clarifier ou Vérifié. La cellule reste vide quand la mesure ne provient pas d’une déclaration.'}
]

const METER_READING_HEADERS = [
  {key: 'readingId', label: 'ID du relevé', description: 'Identifiant du relevé physique dans Partageons l’eau.'},
  {key: 'meterId', label: 'ID du compteur', description: 'Identifiant du compteur dans Partageons l’eau.'},
  {key: 'serialNumber', label: 'Numéro du compteur', description: 'Numéro de série enregistré pour le compteur.'},
  {key: 'identifier', label: 'Identifiant du compteur', description: 'Référence complémentaire enregistrée pour le compteur.'},
  {key: 'pointIds', label: 'IDs des points du périmètre', description: 'Identifiants des points associés à ce compteur dans le périmètre de l’export.'},
  {key: 'pointNames', label: 'Points associés dans le périmètre', description: 'Noms de ces points, dans le même ordre que leurs identifiants.'},
  {key: 'observedAt', label: 'Date et heure exactes (UTC)', description: 'Instant de l’observation en temps universel coordonné (UTC), avec les millisecondes.'},
  {key: 'localDateTime', label: 'Date et heure (Europe/Paris)', description: 'Même instant affiché à l’heure de Paris.'},
  {key: 'index', label: 'Index du compteur (m³)', description: 'Volume cumulé lu sur le compteur, en mètres cubes. Le fichier conserve les chiffres du relevé sous forme de texte.'},
  {key: 'status', label: 'État du relevé', description: '« Utilisable » ou « Exclu » selon l’état retenu pour la version courante du relevé.'},
  {key: 'quality', label: 'Qualité fournie', description: 'Indication de qualité transmise avec le relevé.'},
  {key: 'origin', label: 'Origine fournie', description: 'Origine indiquée par la source du relevé.'},
  {key: 'reason', label: 'Motif d’exclusion', description: 'Motif enregistré lorsqu’un relevé est exclu.'},
  {key: 'scope', label: 'Portée de l’index', description: 'L’index correspond au compteur entier, y compris lorsqu’il est partagé entre plusieurs exploitations.'}
]

const columnDefinitions = headers => headers.map(({label, description}) => ({name: label, description}))
const measureGlossary = {name: 'Données', fields: columnDefinitions(EXPORT_HEADERS)}
const meterReadingGlossary = {name: 'Index des compteurs', fields: columnDefinitions(METER_READING_HEADERS)}

export function getDataExportGlossary(user, permissions) {
  const result = {}
  if (user.role === 'ADMIN' || permissions.includes('export.volumes')) {
    result.volumes = user.role === 'ADMIN' ? [measureGlossary, meterReadingGlossary] : [measureGlossary]
  }
  if (user.role === 'ADMIN' || permissions.includes('export.agence-eau')) {
    result['agence-eau'] = agencyExportGlossary
  }
  return result
}

export function assertMeterReadingExportAccess(user, filters) {
  if (filters.includeMeterReadings && user?.role !== 'ADMIN') {
    const error = new Error('L’export des index physiques des compteurs est réservé aux administrateurs.')
    error.status = 403
    throw error
  }
}

export function meterReadingToExportObject(row) {
  return {
    readingId: row.readingId,
    meterId: row.meterId,
    serialNumber: row.serialNumber ?? '',
    identifier: row.identifier ?? '',
    pointIds: row.pointIds,
    pointNames: row.pointNames,
    observedAt: new Date(row.observedAt).toISOString(),
    localDateTime: row.localDateTime,
    // Keep the exact decimal as text: Excel numbers have only 15 significant digits.
    index: decimalToString(row.index),
    status: row.admissible ? 'Utilisable' : 'Exclu',
    quality: row.quality ?? '',
    origin: row.origin ?? '',
    reason: row.reason ?? '',
    scope: 'Index physique du compteur, non réparti entre les exploitations'
  }
}

function getArray(value) {
  return Array.isArray(value) ? value : []
}

function sortByLabel(items) {
  return [...items].sort((a, b) =>
    String(a.label || a.name || '').localeCompare(String(b.label || b.name || ''), 'fr', {
      sensitivity: 'base'
    })
  )
}

function toUtcDateTimeParts(value) {
  if (!value) {
    return {
      date: '',
      time: '',
      dateTime: ''
    }
  }

  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) {
    return {
      date: '',
      time: '',
      dateTime: ''
    }
  }

  const iso = date.toISOString()
  const datePart = iso.slice(0, 10)
  const timePart = iso.slice(11, 19)
  const visibleTime = timePart === '00:00:00' ? '' : timePart

  return {
    date: datePart,
    time: visibleTime,
    dateTime: visibleTime ? `${datePart} ${visibleTime}` : datePart
  }
}

const meterDateTimeFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
})

function toMeterDateTimeParts(value) {
  const date = value ? new Date(value) : null
  if (!date || Number.isNaN(date.getTime())) return {date: '', time: '', dateTime: ''}

  const parts = Object.fromEntries(meterDateTimeFormatter.formatToParts(date).map(part => [part.type, part.value]))
  const datePart = `${parts.year}-${parts.month}-${parts.day}`
  const milliseconds = date.getUTCMilliseconds()
  const time = `${parts.hour}:${parts.minute}:${parts.second}${milliseconds ? `.${String(milliseconds).padStart(3, '0')}` : ''}`
  return {date: datePart, time, dateTime: `${datePart} ${time}`}
}

function decimalToString(value) {
  if (value === null || value === undefined) {
    return ''
  }

  if (typeof value === 'object' && typeof value.toString === 'function') {
    return value.toString()
  }

  return String(value)
}

function getActorName(prefix, row) {
  const socialReason = row[`${prefix}SocialReason`]
  if (socialReason) {
    return socialReason
  }

  return [
    row[`${prefix}FirstName`],
    row[`${prefix}LastName`]
  ].filter(Boolean).join(' ') || row[`${prefix}Email`] || ''
}

function getValueType(metricTypeCode) {
  return parametersConfig[normalizeMetricTypeCode(metricTypeCode)]?.valueType || ''
}

function getValueTypeLabel(metricTypeCode) {
  const valueType = getValueType(metricTypeCode)

  if (valueType === 'cumulative') {
    return 'Cumulée sur période'
  }

  if (valueType === 'instantaneous') {
    return 'Ponctuelle'
  }

  return valueType
}

function isCumulativeValue(metricTypeCode) {
  return getValueType(metricTypeCode) === 'cumulative'
}

function getMetricTypeLabel(metricTypeCode) {
  const normalizedMetricTypeCode = normalizeMetricTypeCode(metricTypeCode)
  return parametersConfig[normalizedMetricTypeCode]?.label || normalizedMetricTypeCode || ''
}

function getMappedLabel(labels, value) {
  return value ? (labels[value] ?? value) : ''
}

function formatNullableBoolean(value) {
  if (value === true) {
    return 'Oui'
  }

  if (value === false) {
    return 'Non'
  }

  return 'Non renseigné'
}

function getUsageColumns(row) {
  if (row.usageKind === 'SUB_USAGE') {
    return {
      usageCode: row.parentUsageCode || '',
      usageLibelle: row.parentUsageLabel || '',
      sousUsageCode: row.usageCode || '',
      sousUsageLibelle: row.usageLabel || ''
    }
  }

  return {
    usageCode: row.usageCode || '',
    usageLibelle: row.usageLabel || '',
    sousUsageCode: '',
    sousUsageLibelle: ''
  }
}

function decimalToExcelValue(value) {
  if (value === null || value === undefined) {
    return ''
  }

  const stringValue = decimalToString(value)
  const numericValue = Number(stringValue)

  return Number.isFinite(numericValue) ? numericValue : stringValue
}

function getVisiblePeriodEnd(periodStart, periodEnd, frequency) {
  if (!periodEnd) {
    return null
  }

  const start = periodStart instanceof Date ? periodStart : new Date(periodStart)
  const end = periodEnd instanceof Date ? new Date(periodEnd) : new Date(periodEnd)
  const dateOnlyFrequencies = new Set(['1 day', '1 week', '1 month', '1 quarter', '1 year'])

  if (
    !Number.isNaN(start.getTime())
    && !Number.isNaN(end.getTime())
    && end > start
    && dateOnlyFrequencies.has(frequency)
  ) {
    end.setUTCDate(end.getUTCDate() - 1)
  }

  return end
}

function getMeasurementAndPeriodColumns(row) {
  // Physical intervals contain instants; legacy calendar measures keep their
  // existing representation. Do not reinterpret them as Paris instants.
  const exactMeterInterval = row.calculationStrategy === 'METER' && row.frequency === 'irregular'
  const native = isNativeTemporal(row.chunkMetadata)
  const formatPeriod = native ? nativeDateTimeParts : exactMeterInterval ? toMeterDateTimeParts : toUtcDateTimeParts
  const hasInterval = native ? new Date(row.periodEnd) > new Date(row.periodStart) : isCumulativeValue(row.metricTypeCode)
  if (!hasInterval) {
    const measurement = formatPeriod(row.periodStart)

    return {
      dateMesure: measurement.date,
      heureMesure: measurement.time,
      dateHeureMesure: measurement.dateTime,
      dateDebutPeriode: '',
      heureDebutPeriode: '',
      dateHeureDebutPeriode: '',
      dateFinPeriode: '',
      heureFinPeriode: '',
      dateHeureFinPeriode: ''
    }
  }

  const periodStart = formatPeriod(row.periodStart)
  const periodEnd = formatPeriod(native ? row.periodEnd : getVisiblePeriodEnd(row.periodStart, row.periodEnd, row.frequency))

  return {
    dateMesure: '',
    heureMesure: '',
    dateHeureMesure: '',
    dateDebutPeriode: periodStart.date,
    heureDebutPeriode: periodStart.time,
    dateHeureDebutPeriode: periodStart.dateTime,
    dateFinPeriode: periodEnd.date,
    heureFinPeriode: periodEnd.time,
    dateHeureFinPeriode: periodEnd.dateTime
  }
}

export function rowToExportObject(row) {
  const usageColumns = getUsageColumns(row)
  const measurementAndPeriodColumns = getMeasurementAndPeriodColumns(row)

  return {
    pointPrelevementId: row.pointPrelevementId || '',
    pointPrelevementNom: row.pointPrelevementNom || '',
    fonctionPoint: getMappedLabel(POINT_FLOW_TYPE_LABELS, row.flowType),
    originePoint: getMappedLabel(POINT_ORIGIN_LABELS, row.nature),
    typePrelevementRejet: getMappedLabel(POINT_WITHDRAWAL_TYPE_LABELS, row.withdrawalType),
    commune: row.communeName || '',
    codeCommune: row.communeCode || '',
    codeBss: row.codeBSS || '',
    codeOpr: row.codeOPR || '',
    typeMilieu: getMappedLabel(WATER_BODY_TYPE_LABELS, row.waterBodyType),
    zre: formatNullableBoolean(row.isZre),
    ...usageColumns,
    preleveurId: row.preleveurId || '',
    preleveurNom: getActorName('preleveur', row),
    preleveurEmail: row.preleveurEmail || '',
    exploitationId: row.exploitationId || '',
    countingCode: row.countingCode ?? '',
    collecteurId: row.collecteurId || '',
    collecteurNom: getActorName('collecteur', row),
    collecteurEmail: row.collecteurEmail || '',
    compteurId: row.compteurId || '',
    numeroCompteur: row.serialNumber || '',
    identifiantCompteur: row.identifier || '',
    donneeTelerelevee: row.isTelemetry ? 'Oui' : 'Non',
    typeDonnee: getMetricTypeLabel(row.metricTypeCode),
    unite: row.unit || '',
    ...measurementAndPeriodColumns,
    valeur: isNativeTemporal(row.chunkMetadata) ? decimalToString(row.value) : decimalToExcelValue(row.value),
    remarque: row.remark ?? '',
    frequence: row.frequency || '',
    typeValeur: isNativeTemporal(row.chunkMetadata)
      ? ({cumulative: 'Cumulée sur période', instantaneous: 'Ponctuelle', average: 'Moyenne', minimum: 'Minimum', maximum: 'Maximum', median: 'Médiane', 'delta-index': 'Différence d’index', raw: 'Autre'}[row.chunkMetadata.valueType] ?? row.chunkMetadata.valueType ?? '')
      : getValueTypeLabel(row.metricTypeCode),
    fuseauHoraire: isNativeTemporal(row.chunkMetadata) ? NATIVE_TIME_ZONE : row.calculationStrategy === 'METER' && row.frequency === 'irregular' ? 'Europe/Paris' : '',
    statutVerification: {NON_VERIFIE: 'Non vérifié', A_CLARIFIER: 'À clarifier', VERIFIE: 'Vérifié'}[row.verificationStatus] ?? '',
    borneFinExclusive: isNativeTemporal(row.chunkMetadata) && new Date(row.periodEnd) > new Date(row.periodStart) ? 'Oui' : '',
    origineDonnee: row.calculationStrategy === 'METER'
      ? 'Calculée à partir des index du compteur'
      : getMappedLabel(DATA_KIND_LABELS, row.valueKind)
  }
}

export async function buildXlsxBuffer(rows, {meterRows = null} = {}) {
  const workbook = new ExcelJS.Workbook()
  workbook.creator = 'Partageons l’Eau'
  workbook.created = new Date()

  const worksheet = workbook.addWorksheet('Données', {
    views: [
      {
        state: 'frozen',
        ySplit: 1
      }
    ]
  })

  worksheet.columns = EXPORT_HEADERS.map(header => ({
    header: header.label,
    key: header.key,
    width: Math.min(Math.max(header.label.length + 2, 14), 42)
  }))

  worksheet.getRow(1).font = {bold: true}
  worksheet.getRow(1).alignment = {vertical: 'middle', wrapText: true}
  worksheet.autoFilter = {
    from: {
      row: 1,
      column: 1
    },
    to: {
      row: 1,
      column: EXPORT_HEADERS.length
    }
  }

  worksheet.addRows(rows)
  worksheet.getColumn('valeur').numFmt = '#,##0.########'

  if (meterRows !== null) {
    const meterSheet = workbook.addWorksheet('Index des compteurs', {views: [{state: 'frozen', ySplit: 1}]})
    meterSheet.columns = METER_READING_HEADERS.map(header => ({
      header: header.label, key: header.key, width: Math.min(Math.max(header.label.length + 2, 18), 48)
    }))
    meterSheet.getRow(1).font = {bold: true}
    meterSheet.getRow(1).alignment = {vertical: 'middle', wrapText: true}
    meterSheet.autoFilter = {from: {row: 1, column: 1}, to: {row: 1, column: METER_READING_HEADERS.length}}
    meterSheet.addRows(meterRows)
    meterSheet.getColumn('index').numFmt = '@'
  }

  const buffer = await workbook.xlsx.writeBuffer()
  return Buffer.from(buffer)
}

// The worker writes committed rows to disk instead of retaining the SQL result,
// Excel's complete cell model and the compressed XLSX buffer at the same time.
export async function buildXlsxFile(rows, filename, {meterRows = null} = {}) {
  const stream = createWriteStream(filename, {mode: 0o600})
  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({stream, useStyles: true, useSharedStrings: false})
  workbook.creator = 'Partageons l’Eau'
  workbook.created = new Date()
  let streamError
  stream.on('error', error => { streamError = error })
  workbook.zip.on('error', error => { streamError = error })
  const drainWorksheet = async sheet => {
    // ExcelJS 4's StreamBuf.write() ignores the downstream write result. Wait
    // for its ZIP destination to consume the preceding batch, otherwise native
    // buffers can grow even though rows and the JavaScript heap stay bounded.
    while (sheet.stream.pipes.length === 0) {
      if (streamError) throw streamError
      await setImmediate()
    }
    await Promise.all(sheet.stream.pipes.map(destination => new Promise((resolve, reject) => {
      destination.write(Buffer.alloc(0), error => error ? reject(error) : resolve())
    })))
    if (streamError) throw streamError
  }
  const appendSheet = async (name, headers, values, numberColumn, numFmt) => {
    const sheet = workbook.addWorksheet(name, {views: [{state: 'frozen', ySplit: 1}]})
    sheet.columns = headers.map(header => ({
      header: header.label, key: header.key, width: Math.min(Math.max(header.label.length + 2, 14), 42)
    }))
    sheet.getRow(1).font = {bold: true}
    sheet.getRow(1).alignment = {vertical: 'middle', wrapText: true}
    sheet.autoFilter = {from: {row: 1, column: 1}, to: {row: 1, column: headers.length}}
    sheet.getColumn(numberColumn).numFmt = numFmt
    sheet.getRow(1).commit()
    let count = 0
    for await (const row of values) {
      if (++count > MAX_EXCEL_DATA_ROWS) {
        throw new Error('Cet export dépasse la capacité d’une feuille Excel. Réduisez la période ou le périmètre de l’export.')
      }
      if (streamError) throw streamError
      sheet.addRow(row).commit()
      // Let compression, file writes and BullMQ lock renewal progress together.
      if (count % EXPORT_BATCH_SIZE === 0) await drainWorksheet(sheet)
    }
    sheet.commit()
    return count
  }
  try {
    let rowCount = await appendSheet('Données', EXPORT_HEADERS, rows, 'valeur', '#,##0.########')
    if (meterRows !== null) {
      rowCount += await appendSheet('Index des compteurs', METER_READING_HEADERS, meterRows, 'index', '@')
    }
    await workbook.commit()
    if (streamError) throw streamError
    return rowCount
  } catch (error) {
    workbook.zip.abort()
    stream.destroy()
    throw error
  }
}

function uuidList(ids) {
  return Prisma.join(ids.map(id => Prisma.sql`${id}::uuid`))
}

function getUsageIdsSql(usageIds) {
  return Prisma.join(usageIds.map(usageId => Prisma.sql`${usageId}::uuid`))
}

function getWaterBodyTypesSql(waterBodyTypes) {
  return Prisma.join(waterBodyTypes.map(waterBodyType => Prisma.sql`${waterBodyType}::"WaterBodyType"`))
}

function getCumulativeMetricTypeCodesSql() {
  return Prisma.join(CUMULATIVE_METRIC_TYPE_CODES.map(metricTypeCode => Prisma.sql`${metricTypeCode}`))
}

function getStatusSql() {
  return Prisma.join(
    NON_REJECTED_CHUNK_INSTRUCTION_STATUSES.map(status => Prisma.sql`${status}::"ChunkInstructionStatus"`)
  )
}

function getDateRangeFilterSql({startDate, endExclusive}) {
  // Legacy measures use calendar timestamps. Physical-meter intervals instead
  // contain exact UTC instants and must overlap the selected Paris calendar days.
  const exactMeterInterval = Prisma.sql`(c."calculationStrategy" = 'METER' AND cv.frequency = 'irregular')`
  const native = Prisma.sql`(COALESCE(c.metadata->>'nativeTemporal', 'false') = 'true')`
  const nativeStart = Prisma.sql`((${startDate.toISOString().slice(0, 10)}::timestamp AT TIME ZONE 'Indian/Reunion') AT TIME ZONE 'UTC')`
  const nativeEnd = Prisma.sql`((${endExclusive.toISOString().slice(0, 10)}::timestamp AT TIME ZONE 'Indian/Reunion') AT TIME ZONE 'UTC')`
  const meterStart = Prisma.sql`((${startDate.toISOString().slice(0, 10)}::timestamp AT TIME ZONE 'Europe/Paris') AT TIME ZONE 'UTC')`
  const meterEnd = Prisma.sql`((${endExclusive.toISOString().slice(0, 10)}::timestamp AT TIME ZONE 'Europe/Paris') AT TIME ZONE 'UTC')`
  return Prisma.sql`
    AND (
      (${exactMeterInterval} AND cv."periodStart" < ${meterEnd} AND cv."periodEnd" > ${meterStart})
      OR (${native} AND cv."periodStart" < ${nativeEnd} AND (
        cv."periodEnd" > ${nativeStart}
        OR (cv."periodEnd" = cv."periodStart" AND cv."periodStart" >= ${nativeStart})
      ))
      OR (NOT ${native} AND NOT ${exactMeterInterval} AND (
      (
        cv."metricTypeCode" IN (${getCumulativeMetricTypeCodesSql()})
        AND cv."periodStart" < ${endExclusive}
        AND cv."periodEnd" > ${startDate}
      )
      OR (
        cv."metricTypeCode" NOT IN (${getCumulativeMetricTypeCodesSql()})
        AND cv."periodStart" >= ${startDate}
        AND cv."periodStart" < ${endExclusive}
      )
      ))
    )
  `
}

function getZoneFilterSql({user, selectedZoneIds, allowedZoneIds}) {
  const mustFilterByZone = user.role !== 'ADMIN' || selectedZoneIds.length > 0
  if (!mustFilterByZone) {
    return Prisma.empty
  }

  const zoneIds = selectedZoneIds.length > 0 ? selectedZoneIds : allowedZoneIds
  if (zoneIds.length === 0) {
    return Prisma.sql`AND false`
  }

  return Prisma.sql`
    AND EXISTS (
      SELECT 1
      FROM "PointPrelevementZone" export_ppz
      WHERE export_ppz."pointPrelevementId" = p.id
        AND export_ppz."zoneId" IN (${uuidList(zoneIds)})
    )
  `
}

export function getUsageFilterSql(usageIds) {
  if (usageIds.length === 0) {
    return Prisma.empty
  }

  return Prisma.sql`
    AND EXISTS (
      SELECT 1
      FROM "DeclarantPointPrelevement" export_dpp
      LEFT JOIN "SandreWaterUse" export_usage ON export_usage.id = export_dpp."usageId"
      WHERE export_dpp."pointPrelevementId" = p.id
        AND (
          export_dpp."usageId" IN (${getUsageIdsSql(usageIds)})
          OR export_usage."parentId" IN (${getUsageIdsSql(usageIds)})
          OR EXISTS (
            SELECT 1
            FROM "DeclarantPointPrelevementSecondaryUsage" export_secondary_usage_link
            JOIN "SandreWaterUse" export_secondary_usage
              ON export_secondary_usage.id = export_secondary_usage_link."usageId"
            WHERE export_secondary_usage_link."exploitationId" = export_dpp.id
              AND (
                export_secondary_usage_link."usageId" IN (${getUsageIdsSql(usageIds)})
                OR export_secondary_usage."parentId" IN (${getUsageIdsSql(usageIds)})
              )
          )
        )
    )
  `
}

function getWaterBodyTypeFilterSql(waterBodyTypes) {
  if (waterBodyTypes.length === 0) {
    return Prisma.empty
  }

  return Prisma.sql`
    AND p."waterBodyType" IN (${getWaterBodyTypesSql(waterBodyTypes)})
  `
}

export function normalizeExportFilters(filters = {}) {
  if (filters.kind === 'agence-eau') {
    return {kind: 'agence-eau', year: filters.year, zoneIds: getArray(filters.zoneIds),
      ...(filters.onlyWithAgencyPointId === true && {onlyWithAgencyPointId: true})}
  }
  return {
    startDate: filters.startDate,
    endDate: filters.endDate,
    includeMeterReadings: filters.includeMeterReadings === true,
    pointIds: getArray(filters.pointIds),
    preleveurIds: getArray(filters.preleveurIds),
    metricTypeCodes: getArray(filters.metricTypeCodes),
    usageIds: getArray(filters.usageIds),
    zoneIds: getArray(filters.zoneIds),
    sandreZoneIds: getArray(filters.sandreZoneIds),
    sandreZones: getArray(filters.sandreZones),
    waterBodyTypes: getArray(filters.waterBodyTypes)
  }
}

function serializeDataExport(dataExport, {downloadUrl = null} = {}) {
  return {
    id: dataExport.id,
    status: dataExport.status,
    filters: normalizeExportFilters(dataExport.filters),
    fileName: dataExport.fileName,
    rowCount: dataExport.rowCount,
    errorMessage: dataExport.errorMessage,
    createdAt: dataExport.createdAt,
    startedAt: dataExport.startedAt,
    completedAt: dataExport.completedAt,
    failedAt: dataExport.failedAt,
    downloadUrl
  }
}

function getExportPermission(filters) {
  return filters.kind === 'agence-eau' ? 'export.agence-eau' : 'export.volumes'
}

async function getAllowedZonesForUser(user, permission) {
  const permittedZoneIds = await getPermissionZoneIdsForUser(user, permission)
  const zoneWhere = {
    id: {in: permittedZoneIds},
    ...(permission === 'export.volumes' && {
      pointPrelevementZones: {some: {pointPrelevement: {deletedAt: null}}}
    })
  }

  const select = {
    id: true,
    type: true,
    code: true,
    name: true
  }

  return prisma.zone.findMany({
    where: zoneWhere,
    select,
    orderBy: [
      {type: 'asc'},
      {name: 'asc'}
    ]
  })
}

async function resolveExportScope({user, filters, validateSandreSelection = true}) {
  const allowedZones = await getAllowedZonesForUser(user, getExportPermission(filters))
  const allowedZoneIds = allowedZones.map(zone => zone.id)
  const allowedZoneIdSet = new Set(allowedZoneIds)
  const requestedZoneIds = [...new Set(filters.zoneIds)]
  const selectedZoneIds = requestedZoneIds.length > 0
    ? requestedZoneIds.filter(zoneId => allowedZoneIdSet.has(zoneId))
    : allowedZoneIds
  const checkSandre = validateSandreSelection && filters.kind !== 'agence-eau'
  const requestedSandreZoneIds = checkSandre
    ? [...new Set(filters.sandreZoneIds)]
    : []
  const selectedSandreZones = checkSandre
    ? await getAccessibleSandreZones({
      user,
      allowedZoneIds,
      sandreZoneIds: requestedSandreZoneIds
    })
    : []
  const selectedSandreZoneIdSet = new Set(selectedSandreZones.map(zone => zone.id))

  return {
    allowedZones,
    allowedZoneIds,
    selectedZoneIds,
    rejectedZoneIds: requestedZoneIds.filter(zoneId => !allowedZoneIdSet.has(zoneId)),
    selectedSandreZones,
    rejectedSandreZoneIds: requestedSandreZoneIds.filter(
      sandreZoneId => !selectedSandreZoneIdSet.has(sandreZoneId)
    )
  }
}

async function assertDataExportDownloadAccess(user, dataExport) {
  const filters = normalizeExportFilters(dataExport.filters)
  assertMeterReadingExportAccess(user, filters)
  if (user.role === 'ADMIN') {
    return
  }

  const zoneIds = [...new Set(filters.zoneIds)]
  if (zoneIds.length === 0) {
    const error = new Error('Le périmètre de cet ancien export ne peut pas être vérifié. Générez un nouvel export.')
    error.status = 403
    throw error
  }

  const permittedZoneIds = await getPermissionZoneIdsForUser(
    user,
    getExportPermission(filters),
    {zoneIds}
  )

  if (permittedZoneIds.length !== zoneIds.length) {
    const error = new Error('Vous n’avez plus accès à toutes les zones contenues dans cet export.')
    error.status = 403
    throw error
  }
}

function selectedPointsAndActors(filters, meter = false) {
  const preleveur = meter ? Prisma.sql`exploitation."declarantUserId"` : Prisma.sql`c."preleveurUserId"`
  return Prisma.sql`
    ${filters.pointIds?.length ? Prisma.sql`AND p.id IN (${uuidList(filters.pointIds)})` : Prisma.empty}
    ${filters.preleveurIds?.length ? Prisma.sql`AND ${preleveur} IN (${uuidList(filters.preleveurIds)})` : Prisma.empty}
  `
}

function buildExportRowsScopeSql({user, filters, allowedZoneIds}) {
  const startDate = new Date(`${filters.startDate}T00:00:00.000Z`)
  const endExclusive = new Date(`${filters.endDate}T00:00:00.000Z`)
  endExclusive.setUTCDate(endExclusive.getUTCDate() + 1)
  return Prisma.sql`
    FROM "Chunk" c
    INNER JOIN "Source" s ON s.id = c."sourceId"
    LEFT JOIN "ChunkValueSummary" export_summary ON export_summary."chunkId" = c.id
      AND export_summary.valid AND export_summary."formatVersion" = ${CHUNK_VALUE_SUMMARY_VERSION}
    LEFT JOIN "Compteur" compteur ON compteur.id = c."compteurId"
    LEFT JOIN "DeclarantPointPrelevement" exploitation ON exploitation.id = c."exploitationId"
    INNER JOIN "PointPrelevement" p ON p.id = c."pointPrelevementId"
    INNER JOIN "SandreWaterUse" usage ON usage.id = c."usageId"
    LEFT JOIN "SandreWaterUse" parent_usage ON parent_usage.id = usage."parentId"
    LEFT JOIN "Declaration" declaration ON declaration.id = s."declarationId"
    LEFT JOIN "Declarant" preleveur ON preleveur."userId" = c."preleveurUserId"
    LEFT JOIN "User" preleveur_user ON preleveur_user.id = preleveur."userId"
    LEFT JOIN "Declarant" collecteur ON collecteur."userId" = c."collecteurUserId"
    LEFT JOIN "User" collecteur_user ON collecteur_user.id = collecteur."userId"
    JOIN LATERAL (
      SELECT cv.* FROM "ChunkValue" cv
      WHERE cv."chunkId" = c.id
        ${getDateRangeFilterSql({startDate, endExclusive})}
        ${filters.metricTypeCodes?.length ? Prisma.sql`AND cv."metricTypeCode" IN (${Prisma.join(filters.metricTypeCodes.flatMap(getCompatibleMetricTypeCodes))})` : Prisma.empty}
      -- Keep this correlated lookup: flattening it scans every territory's values.
      OFFSET 0
    ) cv ON true
    WHERE p."deletedAt" IS NULL
      ${selectedPointsAndActors(filters)}
      AND s.status = 'COMPLETED'
      AND c."instructionStatus" IN (${getStatusSql()})
      -- Conservative prefilter only: exact legacy/Paris/Reunion bounds stay below.
      -- Missing or invalid summaries always fall back to the indexed values.
      AND (export_summary."chunkId" IS NULL OR EXISTS (
        SELECT 1 FROM jsonb_to_recordset(export_summary.groups) AS g(
          "minPeriodStart" timestamp, "maxPeriodStart" timestamp, "maxPeriodEnd" timestamp
        )
        WHERE g."minPeriodStart" < ${endExclusive}
          AND GREATEST(g."maxPeriodStart", g."maxPeriodEnd") >= ${startDate}::timestamp - interval '1 day'
      ))
      ${getZoneFilterSql({user, selectedZoneIds: filters.zoneIds, allowedZoneIds})}
      ${getUsageFilterSql(filters.usageIds)}
      ${getWaterBodyTypeFilterSql(filters.waterBodyTypes)}
      ${getSandreZoneFilterSql(filters.sandreZoneIds)}
  `
}

// Count only native values, with exactly the same joins, dates and permissions
// as the export below. Legacy exports keep their existing behavior.
export async function countNativeExportRows({client = prisma, ...options}) {
  const [result] = await client.$queryRaw`
    SELECT COUNT(*)::bigint AS count
    ${buildExportRowsScopeSql(options)}
      AND c.metadata->>'nativeTemporal' = 'true'
  `
  return Number(result?.count ?? 0)
}

export async function queryExportRows({client = prisma, ...options}) {
  const nativeCount = await countNativeExportRows({...options, client})
  if (nativeCount > MAX_NATIVE_EXPORT_VALUES) {
    const error = new Error('Cet export dépasse 100 000 valeurs importées. Réduisez la période ou le périmètre de l’export.')
    error.status = 400
    throw error
  }

  return client.$queryRaw`${buildExportRowsQuery(options)}`
}

function buildExportRowsQuery(options) {
  return Prisma.sql`
    SELECT
      p.id AS "pointPrelevementId",
      p.name AS "pointPrelevementNom",
      p."communeName" AS "communeName",
      p."communeCode" AS "communeCode",
      p."codeBSS" AS "codeBSS",
      p."codeOPR" AS "codeOPR",
      p."waterBodyType"::text AS "waterBodyType",
      p.nature::text AS "nature",
      p."withdrawalType"::text AS "withdrawalType",
      p."isZre" AS "isZre",
      COALESCE(
        c."flowType"::text,
        p."flowType"::text,
        CASE
          WHEN cv."metricTypeCode" = ${LEGACY_METRIC_TYPE_CODES.VOLUME_REJETE} THEN 'REJET'
          WHEN cv."metricTypeCode" IN (
            ${LEGACY_METRIC_TYPE_CODES.VOLUME_PRELEVE},
            ${LEGACY_METRIC_TYPE_CODES.DEBIT_PRELEVE}
          ) THEN 'PRELEVEMENT'
          ELSE NULL
        END
      ) AS "flowType",
      cv."metricTypeCode" AS "metricTypeCode",
      cv.unit AS "unit",
      cv.frequency AS "frequency",
      cv."valueKind"::text AS "valueKind",
      cv."periodStart" AS "periodStart",
      cv."periodEnd" AS "periodEnd",
      cv.value AS "value",
      cv.remark AS "remark",
      jsonb_build_object('nativeTemporal', c.metadata->'nativeTemporal',
        'valueType', c.metadata->'valueType') AS "chunkMetadata",
      c."compteurId" AS "compteurId",
      c."exploitationId" AS "exploitationId",
      exploitation."countingCode" AS "countingCode",
      compteur."serialNumber" AS "serialNumber",
      compteur.identifier AS "identifier",
      c."calculationStrategy"::text AS "calculationStrategy",
      usage.code AS "usageCode",
      usage.label AS "usageLabel",
      usage.kind::text AS "usageKind",
      parent_usage.code AS "parentUsageCode",
      parent_usage.label AS "parentUsageLabel",
      preleveur."userId" AS "preleveurId",
      preleveur."socialReason" AS "preleveurSocialReason",
      preleveur_user.email AS "preleveurEmail",
      preleveur_user."firstName" AS "preleveurFirstName",
      preleveur_user."lastName" AS "preleveurLastName",
      collecteur."userId" AS "collecteurId",
      collecteur."socialReason" AS "collecteurSocialReason",
      collecteur_user.email AS "collecteurEmail",
      collecteur_user."firstName" AS "collecteurFirstName",
      collecteur_user."lastName" AS "collecteurLastName",
      declaration."verificationStatus",
      CASE
        WHEN s.type = 'API' OR declaration."dataSourceType" = 'API' THEN true
        ELSE false
      END AS "isTelemetry"
    ${buildExportRowsScopeSql(options)}
    ORDER BY p.name ASC, cv."periodStart" ASC, cv."createdAt" ASC, cv.id ASC
  `
}

export async function queryMeterReadingExportRows({client = prisma, ...options}) {
  assertMeterReadingExportAccess(options.user, {includeMeterReadings: true})
  return client.$queryRaw`${buildMeterReadingExportQuery(options)}`
}

function buildMeterReadingExportQuery({user, filters, allowedZoneIds}) {
  return Prisma.sql`
    WITH scoped_points AS (
      SELECT DISTINCT a."compteurId", p.id, COALESCE(p.name, p.id::text) AS name
      FROM "MeterAllocation" a
      JOIN "DeclarantPointPrelevement" exploitation ON exploitation.id = a."exploitationId"
      JOIN "User" preleveur ON preleveur.id = exploitation."declarantUserId"
      JOIN "PointPrelevement" p ON p.id = exploitation."pointPrelevementId"
      JOIN "Compteur" compteur ON compteur.id = a."compteurId"
      WHERE p."deletedAt" IS NULL AND preleveur."deletedAt" IS NULL AND compteur."deletedAt" IS NULL
        ${selectedPointsAndActors(filters, true)}
        ${filters.metricTypeCodes?.length && !filters.metricTypeCodes.includes('index') ? Prisma.sql`AND false` : Prisma.empty}
        ${getZoneFilterSql({user, selectedZoneIds: filters.zoneIds, allowedZoneIds})}
        ${getUsageFilterSql(filters.usageIds)}
        ${getWaterBodyTypeFilterSql(filters.waterBodyTypes)}
        ${getSandreZoneFilterSql(filters.sandreZoneIds)}
    ), scoped_meters AS (
      SELECT "compteurId", string_agg(id::text, '; ' ORDER BY id) AS "pointIds",
        string_agg(name, '; ' ORDER BY id) AS "pointNames"
      FROM scoped_points GROUP BY "compteurId"
    )
    SELECT r.id AS "readingId", r."compteurId" AS "meterId", compteur."serialNumber", compteur.identifier,
      scoped_meters."pointIds", scoped_meters."pointNames", r."observedAt",
      to_char(r."observedAt" AT TIME ZONE 'Europe/Paris', 'YYYY-MM-DD HH24:MI:SS.MS') AS "localDateTime",
      revision.index::text AS index, revision.admissible, revision.quality, revision.origin, revision.reason
    FROM "MeterReading" r
    JOIN scoped_meters ON scoped_meters."compteurId" = r."compteurId"
    JOIN "Compteur" compteur ON compteur.id = r."compteurId"
    JOIN "MeterReadingRevision" revision ON revision.id = r."currentRevisionId"
    WHERE r."observedAt" >= (${filters.startDate}::date::timestamp AT TIME ZONE 'Europe/Paris')
      AND r."observedAt" < ((${filters.endDate}::date + 1)::timestamp AT TIME ZONE 'Europe/Paris')
    ORDER BY compteur."serialNumber" NULLS LAST, compteur.id, r."observedAt", r.id
  `
}

async function* iterateQueryRows(client, query) {
  const cursor = Prisma.raw(`"export_${randomUUID().replaceAll('-', '')}"`)
  await client.$executeRaw`DECLARE ${cursor} NO SCROLL CURSOR FOR ${query}`
  let failed = false
  try {
    while (true) {
      // The count is a constant, never a request parameter or unbounded result.
      const batch = await client.$queryRaw`FETCH FORWARD 500 FROM ${cursor}`
      if (batch.length === 0) break
      yield* batch
    }
  } catch (error) {
    failed = true
    throw error
  } finally {
    try {
      await client.$executeRaw`CLOSE ${cursor}`
    } catch (error) {
      // A failed SQL statement can already have aborted this transaction.
      // eslint-disable-next-line no-unsafe-finally -- A primary failure is never replaced by a close failure.
      if (!failed) throw error
    }
  }
}

export async function* iterateExportRows({client, ...options}) {
  const nativeCount = await countNativeExportRows({...options, client})
  if (nativeCount > MAX_NATIVE_EXPORT_VALUES) {
    const error = new Error('Cet export dépasse 100 000 valeurs importées. Réduisez la période ou le périmètre de l’export.')
    error.status = 400
    throw error
  }
  for await (const row of iterateQueryRows(client, buildExportRowsQuery(options))) yield rowToExportObject(row)
}

async function* iterateMeterReadingRows({client, ...options}) {
  assertMeterReadingExportAccess(options.user, {includeMeterReadings: true})
  for await (const row of iterateQueryRows(client, buildMeterReadingExportQuery(options))) yield meterReadingToExportObject(row)
}

async function getAgencyYears(zoneIds) {
  const currentYear = getCurrentAgencyCampaignYear()
  const yearsByZone = {}
  if (!zoneIds.length) return {years: [], yearsByZone, defaultYear: null, currentYear}
  const rows = await prisma.$queryRaw(buildAgencyYearsQuery(zoneIds, currentYear))
  for (const {year, zoneId} of rows) (yearsByZone[zoneId] ??= []).push(year)
  const years = [...new Set(rows.map(row => row.year))]
  return {years, yearsByZone, defaultYear: years.find(year => year < currentYear) ?? years[0] ?? null, currentYear}
}

function toExportZoneOption(zone) {
  return {...zone, label: `${zone.name} (${zone.type})`}
}

// Lookup only when a selector is opened. Never load a national directory into the export form.
export async function searchExportOptions(user, {filter, q}, client = prisma) {
  const allowedZoneIds = await getPermissionZoneIdsForUser(user, 'export.volumes', {client})
  if (user.role !== 'ADMIN' && !allowedZoneIds.length) throw Object.assign(new Error('Accès non autorisé.'), {status: 403})
  const zone = getZoneFilterSql({user, selectedZoneIds: [], allowedZoneIds})
  const point = filter === 'points'
  const lookup = point
    ? Prisma.sql`SELECT p.id, concat_ws(' · ', p.name, NULLIF(p."communeName", '')) AS label
        FROM "PointPrelevement" p WHERE p."deletedAt" IS NULL ${zone}`
    : Prisma.sql`SELECT d."userId" AS id,
        concat_ws(' · ', COALESCE(NULLIF(d."socialReason", ''), NULLIF(trim(concat_ws(' ', u."firstName", u."lastName")), ''), u.email), NULLIF(d.siret, '')) AS label
        FROM "Declarant" d JOIN "User" u ON u.id = d."userId"
        WHERE u."deletedAt" IS NULL AND EXISTS (
          SELECT 1 FROM "Chunk" c JOIN "PointPrelevement" p ON p.id = c."pointPrelevementId"
          JOIN "Source" s ON s.id = c."sourceId"
          WHERE c."preleveurUserId" = d."userId" AND p."deletedAt" IS NULL
            AND c."instructionStatus" IN (${getStatusSql()}) AND s.status = 'COMPLETED' ${zone}
          ${user.role === 'ADMIN' ? Prisma.sql`UNION ALL SELECT 1 FROM "MeterAllocation" a
            JOIN "DeclarantPointPrelevement" e ON e.id = a."exploitationId"
            JOIN "PointPrelevement" p ON p.id = e."pointPrelevementId"
            WHERE e."declarantUserId" = d."userId" AND p."deletedAt" IS NULL` : Prisma.empty}
        )`
  const terms = q.trim().split(/\s+/).filter(Boolean)
  const rows = await client.$queryRaw`
    SELECT id AS value, label FROM (${lookup}) candidates
    ${terms.length ? Prisma.sql`WHERE ${Prisma.join(terms.map(term =>
      Prisma.sql`strpos(lower(public.unaccent(label)), lower(public.unaccent(${term}::text))) > 0`), ' AND ')}` : Prisma.empty}
    ORDER BY label, id LIMIT 51`
  return {items: rows.slice(0, 50), hasMore: rows.length > 50}
}

export async function getDataExportOptions(user) {
  const [zones, agencyZones] = await Promise.all([
    getAllowedZonesForUser(user, 'export.volumes'), getAllowedZonesForUser(user, 'export.agence-eau')
  ])
  const allowedZoneIds = zones.map(zone => zone.id)
  const [sandreZones, agencyYears, waterUses] = await Promise.all([
    getAccessibleSandreZones({user, allowedZoneIds}),
    getAgencyYears(agencyZones.map(zone => zone.id)),
    prisma.sandreWaterUse.findMany({
      select: {
        id: true,
        code: true,
        kind: true,
        parentId: true,
        label: true,
        mnemonic: true
      },
      orderBy: [
        {kind: 'asc'},
        {label: 'asc'}
      ]
    })
  ])

  return {
    canExportMeterReadings: user.role === 'ADMIN',
    parameters: sortByLabel(Object.keys(parametersConfig).map(value => {
      const label = getMetricTypeLabel(value)
      return {value, label: value === 'pH' ? value : label[0].toLocaleUpperCase('fr-FR') + label.slice(1)}
    })),
    sandreZones: sandreZones.map(toSandreZoneOption),
    zones: zones.map(toExportZoneOption),
    agency: {zones: agencyZones.map(toExportZoneOption), ...agencyYears},
    usages: sortByLabel(waterUses.map(waterUse => ({
      id: waterUse.id,
      code: waterUse.code,
      kind: waterUse.kind,
      parentId: waterUse.parentId,
      label: waterUse.label,
      mnemonic: waterUse.mnemonic
    }))),
    waterBodyTypes: Object.entries(WATER_BODY_TYPE_LABELS).map(([value, label]) => ({
      value,
      label
    }))
  }
}

export async function createDataExport({user, filters}) {
  const normalizedFilters = normalizeExportFilters(filters)
  assertMeterReadingExportAccess(user, normalizedFilters)
  const scope = await resolveExportScope({user, filters: normalizedFilters})

  if (scope.rejectedZoneIds.length > 0 || (!scope.allowedZoneIds.length && (user.role !== 'ADMIN' || filters.kind === 'agence-eau'))) {
    const error = new Error('Une ou plusieurs zones sélectionnées ne sont pas accessibles.')
    error.status = 403
    throw error
  }

  if (scope.rejectedSandreZoneIds.length > 0) {
    const error = new Error('Une ou plusieurs zones SANDRE sélectionnées ne sont pas accessibles.')
    error.status = 403
    throw error
  }

  if (filters.kind === 'agence-eau') {
    const currentYear = getCurrentAgencyCampaignYear()
    const available = Number.isInteger(filters.year) && filters.year >= 1001 && filters.year <= currentYear
      ? await prisma.$queryRaw(buildAgencyYearsQuery(scope.selectedZoneIds, currentYear, filters.year))
      : []
    if (!available.length) {
      const error = new Error('Aucune donnée de campagne pour cette année sur les zones sélectionnées.')
      error.status = 400
      throw error
    }
  }

  const sandreZones = scope.selectedSandreZones.map(toSandreZoneOption)

  const dataExport = await prisma.dataExport.create({
    data: {
      requestedByUserId: user.id,
      requestedByRole: user.role,
      status: 'PENDING',
      filters: {
        ...normalizedFilters,
        zoneIds: scope.selectedZoneIds,
        ...(filters.kind !== 'agence-eau' && {sandreZoneIds: sandreZones.map(zone => zone.id), sandreZones})
      }
    }
  })

  return serializeDataExport(dataExport)
}

async function findUserExports(user, {id, limit}) {
  const byOwner = Prisma.sql`"requestedByUserId" = ${user.id}::uuid`
  let visibility = Prisma.empty
  if (user.role !== 'ADMIN') {
    const [measures, agency] = await Promise.all([
      getPermissionZoneIdsForUser(user, 'export.volumes'),
      getPermissionZoneIdsForUser(user, 'export.agence-eau')
    ])
    // Un ancien export de mesures ne possède pas de discriminant. Les filtres Agence
    // peuvent contenir plusieurs zones : le droit doit encore couvrir chacune.
    visibility = Prisma.sql`AND (
      (COALESCE(filters->>'kind', 'measures') = 'measures' AND ${measures.length > 0}) OR
      (filters->>'kind' = 'agence-eau' AND (filters->'zoneIds')::jsonb <> '[]'::jsonb
       AND (filters->'zoneIds')::jsonb <@ ${JSON.stringify(agency)}::jsonb)
    )`
  }
  return prisma.$queryRaw`
    SELECT * FROM "DataExport" WHERE ${byOwner} ${visibility} ${id ? Prisma.sql`AND id = ${id}::uuid` : Prisma.empty}
    ORDER BY "createdAt" DESC, id LIMIT ${limit}
  `
}

export async function listDataExports(user, {limit = 20} = {}) {
  const rows = await findUserExports(user, {limit})
  return rows.map(row => serializeDataExport(row))
}

export async function getDataExportForUser(user, dataExportId) {
  const [dataExport] = await findUserExports(user, {id: dataExportId, limit: 1})
  return dataExport ? serializeDataExport(dataExport) : null
}

export async function getDataExportDownloadUrl(user, dataExportId) {
  const dataExport = await prisma.dataExport.findFirst({
    where: {
      id: dataExportId,
      requestedByUserId: user.id
    }
  })

  if (!dataExport) {
    return null
  }

  await assertDataExportDownloadAccess(user, dataExport)

  if (dataExport.status !== 'COMPLETED' || !dataExport.storageKey) {
    const error = new Error('Cet export n’est pas encore disponible.')
    error.status = 409
    throw error
  }

  const storage = createStorageClient(DATA_EXPORTS_BUCKET)
  const downloadUrl = await storage.getPresignedUrl(dataExport.storageKey, {
    filename: dataExport.fileName || 'export-donnees.xlsx',
    ...(dataExport.filters?.kind === 'agence-eau' && {expiresIn: 60}),
    type: XLSX_CONTENT_TYPE
  })

  return serializeDataExport(dataExport, {downloadUrl})
}

export async function deleteDataExport(user, dataExportId) {
  const [dataExport] = await findUserExports(user, {id: dataExportId, limit: 1})

  if (!dataExport) {
    return null
  }

  if (['PENDING', 'PROCESSING'].includes(dataExport.status)) {
    const error = new Error('Cet export est en cours de traitement et ne peut pas encore être supprimé.')
    error.status = 409
    throw error
  }

  if (dataExport.storageKey) {
    await createStorageClient(DATA_EXPORTS_BUCKET).deleteObject(dataExport.storageKey, true)
  }

  await prisma.dataExport.delete({
    where: {
      id: dataExport.id
    }
  })

  return serializeDataExport(dataExport)
}

// pg returns timestamp-without-time-zone using the process timezone by default.
// Export instants are UTC even if a worker's TZ differs from the API's timezone.
function exportCursorClient(connection) {
  const run = async (...args) => {
    const query = Prisma.sql(...args)
    return connection.query({text: query.text,
      values: query.values.map(value => value instanceof Date ? value.toISOString() : value),
      types: {getTypeParser: (oid, format) => oid === 1114 && format !== 'binary'
        ? value => new Date(value.replace(' ', 'T') + 'Z')
        : oid === 1700 && format !== 'binary'
          ? value => new Prisma.Decimal(value)
          : pg.types.getTypeParser(oid, format)}
    })
  }
  return {
    $executeRaw: async (...args) => (await run(...args)).rowCount,
    $queryRaw: async (...args) => (await run(...args)).rows
  }
}

export async function processDataExport(dataExportId, logger = console, {
  client = prisma, pool = pgPool, storageClientFactory = createStorageClient
} = {}) {
  const connection = await pool.connect()
  const lockKey = 'data-export:' + dataExportId
  let acquired = false
  let transactionOpen = false
  let connectionError
  let input
  let temporaryDirectory
  let storage
  let storageKey
  let uploadStarted = false
  let published = false
  let attemptStartedAt
  const onConnectionError = error => {
    connectionError = error
    input?.destroy(error)
  }
  connection.on('error', onConnectionError)
  try {
    const lock = await connection.query('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired', [lockKey])
    acquired = lock.rows[0].acquired
    if (!acquired) throw new Error('Cet export est déjà en cours de traitement.')
    // Read after acquiring the lock, outside the subsequent repeatable snapshot.
    const dataExport = await client.dataExport.findUnique({where: {id: dataExportId}, include: {requestedBy: true}})
    if (!dataExport) throw new Error(`Export introuvable: ${dataExportId}`)
    if (dataExport.status === 'COMPLETED') return serializeDataExport(dataExport)
    const startedAt = new Date()
    // Claim through the connection holding the lock: a disconnected old worker
    // cannot overwrite a successor through another connection in the pool.
    const claim = await connection.query(`UPDATE "DataExport" SET status='PROCESSING', "startedAt"=$2,
      "failedAt"=NULL, "errorMessage"=NULL, "updatedAt"=CURRENT_TIMESTAMP
      WHERE id=$1::uuid AND status<>'COMPLETED' RETURNING id`, [dataExport.id, startedAt.toISOString()])
    if (claim.rowCount !== 1) throw new Error('Cet export a été repris par un autre traitement.')
    attemptStartedAt = startedAt
    const ownedAttempt = {id: dataExport.id, status: 'PROCESSING', startedAt: attemptStartedAt}
    const filters = normalizeExportFilters(dataExport.filters)
    const {requestedBy} = dataExport
    assertMeterReadingExportAccess(requestedBy, filters)
    const scope = await resolveExportScope({user: requestedBy, filters, validateSandreSelection: false})
    if (requestedBy.deletedAt || scope.rejectedZoneIds.length > 0
      || (filters.kind === 'agence-eau' && !filters.zoneIds.length)
      || (requestedBy.role !== 'ADMIN' && !scope.allowedZoneIds.length)) {
      const error = new Error('L’accès à une ou plusieurs zones de cet export a été retiré avant son traitement.')
      error.status = 403
      throw error
    }
    const effectiveFilters = {...filters, zoneIds: scope.selectedZoneIds}
    const filtered = await client.dataExport.updateMany({where: ownedAttempt, data: {filters: effectiveFilters}})
    if (filtered.count !== 1 || connectionError) throw connectionError ?? new Error('Cet export a été repris par un autre traitement.')
    storage = storageClientFactory(DATA_EXPORTS_BUCKET)
    if (dataExport.storageKey) await storage.deleteObject(dataExport.storageKey, true)
    await connection.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    transactionOpen = true
    const options = {user: requestedBy, filters: effectiveFilters, allowedZoneIds: scope.allowedZoneIds,
      client: exportCursorClient(connection)}
    temporaryDirectory = await mkdtemp(path.join(tmpdir(), 'pe-data-export-'))
    const filename = path.join(temporaryDirectory, 'data.xlsx')
    const rowCount = filters.kind === 'agence-eau'
      ? await buildAgencyExport({client: options.client, zoneIds: scope.selectedZoneIds, year: filters.year,
        onlyWithAgencyPointId: filters.onlyWithAgencyPointId, filename})
      : await buildXlsxFile(iterateExportRows(options), filename, {
        meterRows: filters.includeMeterReadings && (!filters.metricTypeCodes.length || filters.metricTypeCodes.includes('index')) ? iterateMeterReadingRows(options) : null
      })
    await connection.query('COMMIT')
    transactionOpen = false
    if (connectionError) throw connectionError
    const timestamp = new Date().toISOString().replaceAll(/[-:]/g, '').slice(0, 15)
    const fileName = filters.kind === 'agence-eau' ? `export-agence-eau-${filters.year}.xlsx` : `export-donnees-${timestamp}.xlsx`
    // Persist the attempt's own key before upload so a crash can be cleaned on
    // retry. A worker losing its connection can never delete a successor's file.
    storageKey = `exports/${dataExport.id}/${randomUUID()}-${fileName}`
    const claimed = await client.dataExport.updateMany({where: ownedAttempt, data: {storageKey}})
    if (claimed.count !== 1) throw new Error('Cet export a été repris par un autre traitement.')
    input = createReadStream(filename)
    uploadStarted = true
    await storage.uploadObject(storageKey, input, {filename: fileName, type: XLSX_CONTENT_TYPE})
    if (connectionError) throw connectionError
    const completedData = {status: 'COMPLETED', fileName, rowCount, completedAt: new Date(), failedAt: null, errorMessage: null}
    const completed = await client.dataExport.updateMany({where: {...ownedAttempt, storageKey}, data: completedData})
    if (completed.count !== 1) throw new Error('Cet export a été repris par un autre traitement.')
    published = true
    logger.log(`[data-export] export ${dataExport.id} terminé: rows=${rowCount}`)
    return serializeDataExport({...dataExport, ...completedData, filters: effectiveFilters, startedAt: attemptStartedAt})
  } catch (error) {
    if (uploadStarted && !published) await storage.deleteObject(storageKey, true).catch(() => {
      logger.log(`[data-export] nettoyage du fichier ${dataExportId} à reprendre`)
    })
    if (attemptStartedAt) await client.dataExport.updateMany({
      where: {id: dataExportId, status: 'PROCESSING', startedAt: attemptStartedAt},
      data: {status: 'FAILED', failedAt: new Date(), errorMessage: error instanceof Error ? error.message : String(error)}
    })
    throw error
  } finally {
    input?.destroy()
    try {
      if (temporaryDirectory) await rm(temporaryDirectory, {recursive: true, force: true})
    } finally {
      try {
        if (transactionOpen) await connection.query('ROLLBACK')
        if (acquired && !connectionError) await connection.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [lockKey])
      } catch (error) {
        connectionError ||= error
      } finally {
        connection.off('error', onConnectionError)
        // Never return a connection with an uncertain session lock to the pool.
        connection.release(connectionError)
      }
    }
  }
}
