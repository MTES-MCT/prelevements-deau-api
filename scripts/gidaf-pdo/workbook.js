import ExcelJS from 'exceljs'

function text(value) {
  if (value?.richText) return value.richText.map(part => part.text).join('').trim()
  return value == null ? '' : String(value).trim()
}

function label(value) {
  return text(value).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
    .replaceAll('’', "'").replace(/\s+/gu, ' ').replace(/:$/u, '').trim()
}

const resultHeaders = ['Point de surveillance', 'Période de mesure', 'Nom du paramètre', 'Code SANDRE du paramètre', 'Résultat', 'Unité']
const pointHeaders = ['Nom', 'Type de point', 'Longitude / Latitude (WGS84)', 'Milieu']

function readRows(workbook, sheetName) {
  const sheet = workbook.getWorksheet(sheetName)
  if (!sheet) throw new Error(`Onglet GIDAF absent : ${sheetName}`)
  const rows = []
  // PDO exports can advertise A1:H1 although hundreds of <row> elements follow.
  sheet.eachRow((row, number) => rows.push({values: row.values, number}))
  return rows
}

function columnIndexes(row, required) {
  if (!row) throw new Error(`En-tête GIDAF absent : ${required.join(', ')}`)
  const columns = new Map()
  row.values.forEach((value, index) => {
    const name = label(value)
    if (!name) return
    if (columns.has(name)) throw new Error(`Colonne GIDAF en double : ${name}`)
    columns.set(name, index)
  })
  for (const name of required) {
    if (!columns.has(label(name))) throw new Error(`Colonne GIDAF absente : ${name}`)
  }
  return (values, name) => values[columns.get(label(name))]
}

function date(value) {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString().slice(0, 10)
  const input = text(value)
  const fr = /^(\d{2})\/(\d{2})\/(\d{4})$/u.exec(input)
  const iso = fr ? `${fr[3]}-${fr[2]}-${fr[1]}` : input
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(iso)) return null
  const timestamp = Date.parse(iso)
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === iso ? iso : null
}

function dateRange(value) {
  const parts = typeof value === 'string' ? value.trim().replace(/\s+/gu, ' ').split(/ (?:à|au) /iu) : [value]
  const start = date(parts[0])
  const end = date(parts.at(-1))
  return parts.length <= 2 && start && end && start <= end ? {start, end} : null
}

function establishmentCode(value) {
  const digits = text(value)
  if (!/^\d{1,10}$/u.test(digits)) throw new Error('Code établissement GIDAF invalide')
  return digits.padStart(10, '0')
}

function identity(rows, expected) {
  const metadata = new Map()
  for (const {values} of rows) {
    const key = label(values[1])
    if (metadata.has(key)) throw new Error(`Champ de synthèse GIDAF en double : ${key}`)
    metadata.set(key, values[2])
  }
  const code = establishmentCode(metadata.get('code etablissement'))
  if (code !== establishmentCode(expected.code)) throw new Error(`Le code établissement du classeur GIDAF diffère du code demandé : ${code}`)
  if (text(metadata.get('annee de declaration')) !== String(expected.year)) throw new Error('L’année du classeur GIDAF diffère de l’année demandée')
  if (label(metadata.get('thematique')) !== 'consommation en eau') throw new Error('Thématique GIDAF inattendue')
  const siret = text(metadata.get('siret')) || null
  if (siret && !/^\d{14}$/u.test(siret)) throw new Error('SIRET du classeur GIDAF invalide')
  const name = text(metadata.get("nom de l'etablissement"))
  if (!name) throw new Error('Nom de l’établissement GIDAF absent')
  return {code, siret, name}
}

function coordinates(value) {
  const parts = text(value).split('/').map(part => part.trim().replace(',', '.'))
  if (parts.length !== 2 || parts.some(part => !/^-?\d+(?:\.\d+)?$/u.test(part))) return null
  const [longitude, latitude] = parts.map(Number)
  return Math.abs(longitude) <= 180 && Math.abs(latitude) <= 90 ? {longitude, latitude} : null
}

function pointFromRow(values, get, code) {
  const name = text(get(values, 'Nom'))
  const kind = label(get(values, 'Type de point'))
  const milieu = label(get(values, 'Milieu'))
  const flowType = kind === "point d'alimentation (amont)" ? 'PRELEVEMENT' : kind.startsWith('point de rejet ') && kind.endsWith('(aval)') ? 'REJET' : null
  const waterBodyType = milieu.startsWith('eaux souterraines') ? 'SOUTERRAIN' : milieu.startsWith('eaux superficielles') ? 'SUPERFICIELLE'
    : milieu.includes('transition') ? 'TRANSITION' : null
  const nature = milieu === 'eau potable (reseau aep)' ? 'AEP' : waterBodyType === 'SOUTERRAIN' ? 'NAPPE' : null
  const sandre = text(get(values, "Code SANDRE masse d'eau"))
  const bss = name.match(/\bBSS[0-9A-Z]{7}\b/igu)
  const identifiers = {codeAIOT: code}
  if (bss?.length === 1) identifiers.codeBSS = bss[0].toUpperCase()
  if (sandre) identifiers.codeSANDREMasseDEau = sandre
  const coordText = text(get(values, 'Longitude / Latitude (WGS84)'))
  const coord = coordinates(coordText)
  const point = {name, flowType, nature, waterBodyType, longitude: coord?.longitude ?? null, latitude: coord?.latitude ?? null,
    identifiers, measures: [], detail: [], reliable: true}
  return {point, invalidCoord: Boolean(coordText && !coord)}
}

const indexLabels = new Set([
  'index', "releve d'index", 'index compteur', 'index du compteur', "index du compteur d'eau", 'index de compteur',
  "releve d'index du compteur", "releve d'index de compteur"
])
const withdrawalLabels = new Set(["volume d'eau preleve", 'volume preleve'])
const dischargeLabels = new Set(["volume d'eau rejete", 'volume rejete'])

function classify(parameter, code, flow) {
  const name = label(parameter)
  if (code === '1552' || name === 'volume moyen journalier') {
    if (code !== '1552' || name !== 'volume moyen journalier') return 'PARAMETER_CONFLICT'
    return flow === 'REJET' ? 'dailyDischarge' : 'FLOW_CONFLICT'
  }
  if (code === '8266' && !withdrawalLabels.has(name)) return 'PARAMETER_CONFLICT'
  if (withdrawalLabels.has(name)) return flow === 'PRELEVEMENT' ? 'volume' : 'FLOW_CONFLICT'
  if (dischargeLabels.has(name)) return flow === 'REJET' ? 'volume' : 'FLOW_CONFLICT'
  return indexLabels.has(name) ? 'index' : 'UNKNOWN_PARAMETER'
}

function numericResult(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string') return null
  const numeric = value.trim().replace(/[\u00a0\u202f ]/gu, '').replace(',', '.')
  return /^\d+(?:\.\d+)?$/u.test(numeric) && Number.isFinite(Number(numeric)) ? Number(numeric) : null
}

function block(point, issues, code, row) {
  point.reliable = false
  issues.push({code, point: point.name, row})
}

function invalidMeasure(type, period, year, unit, value) {
  if (!['volume', 'index', 'dailyDischarge'].includes(type)) return type
  if (!period || (type === 'index' && period.start !== period.end)) return 'INVALID_PERIOD'
  if (!period.start.startsWith(`${year}-`) || !period.end.startsWith(`${year}-`)) return 'OUTSIDE_YEAR'
  if (unit !== (type === 'dailyDischarge' ? 'm3/j' : 'm3')) return 'UNSUPPORTED_UNIT'
  if (value === null || value < 0) return 'INVALID_VALUE'
}

function addResult({values, number}, get, point, year, issues) {
  const parameter = text(get(values, 'Nom du paramètre'))
  const parameterCode = text(get(values, 'Code SANDRE du paramètre'))
  const cellValue = get(values, 'Résultat')
  const unit = text(get(values, 'Unité')).replaceAll('³', '3')
  const sourcePeriod = get(values, 'Période de mesure')
  const period = dateRange(sourcePeriod)
  const meter = text(get(values, 'Numéro de série du compteur')) || undefined
  const value = numericResult(cellValue)
  const raw = {sourceRow: number, parameter, parameterCode, unit, value: value ?? text(cellValue), ...(period ?? {sourcePeriod: text(sourcePeriod)}), ...(meter && {meter})}
  const type = classify(parameter, parameterCode, point.flowType)
  if (type === 'index' && !meter) {
    point.detail.push({...raw, reason: 'MISSING_METER'})
    return
  }
  const misplacedAverage = point.flowType === 'PRELEVEMENT' && (parameterCode === '1552' || label(parameter) === 'volume moyen journalier')
  if (misplacedAverage || type === 'UNKNOWN_PARAMETER') {
    point.detail.push({...raw, reason: type})
    return
  }
  const reason = invalidMeasure(type, period, year, unit, value)
  if (reason) {
    point.detail.push({...raw, reason})
    block(point, issues, reason, number)
    return
  }
  if (type === 'dailyDischarge') {
    point.detail.push({...raw, reason: 'DAILY_DISCHARGE_DISTRIBUTED'})
    const end = Date.parse(period.end)
    for (let timestamp = Date.parse(period.start); timestamp <= end; timestamp += 86_400_000) {
      const day = new Date(timestamp).toISOString().slice(0, 10)
      point.measures.push({...raw, type: 'volume', unit: 'm3', start: day, end: day, dailyRatePeriod: period})
    }
  } else {
    point.measures.push({...raw, type})
  }
}

function fullMonth({start, end}) {
  if (!start.endsWith('-01') || start.slice(0, 7) !== end.slice(0, 7)) return false
  const next = new Date(end)
  next.setUTCDate(next.getUTCDate() + 1)
  return next.getUTCDate() === 1
}

function selectMeasures(point, issues) {
  const seen = new Map()
  const last = new Map()
  const selected = []
  // Longer intervals sort first for an identical starting day, including month day 1.
  const sourceLength = ({dailyRatePeriod}) => dailyRatePeriod ? Date.parse(dailyRatePeriod.end) - Date.parse(dailyRatePeriod.start) : -1
  point.measures.sort((a, b) => a.start.localeCompare(b.start) || b.end.localeCompare(a.end) || sourceLength(a) - sourceLength(b)
    || (a.dailyRatePeriod?.start ?? '').localeCompare(b.dailyRatePeriod?.start ?? ''))
  for (const measure of point.measures) {
    const {type, start, end, value, meter} = measure
    const series = JSON.stringify([type, meter])
    const key = JSON.stringify([series, start, end])
    const previous = last.get(series)
    if (seen.has(key)) {
      const same = seen.get(key) === value
      const reason = same ? 'DUPLICATE' : 'CONFLICTING_VALUES'
      point.detail.push({...measure, reason})
      if (!same) block(point, issues, reason, measure.sourceRow)
      continue
    }
    seen.set(key, value)
    if (previous && start <= previous.end) {
      const covered = type === 'volume' && start === end && fullMonth(previous) && end <= previous.end
      const reason = covered ? 'COVERED_BY_MONTH' : 'OVERLAPPING_PERIODS'
      point.detail.push({...measure, reason})
      if (!covered) block(point, issues, reason, measure.sourceRow)
      continue
    }
    last.set(series, measure)
    selected.push({type, start, end, value, unit: 'm3', ...(meter && {meter}), ...(measure.dailyRatePeriod && {dailyRatePeriod: measure.dailyRatePeriod})})
  }
  point.measures = selected
}

export async function parseGidafWorkbook(buffer, {code, year}) {
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(buffer, {ignoreNodes: ['drawing', 'picture', 'dataValidations', 'conditionalFormatting']})
  const summary = readRows(workbook, 'Synthèse établissement')
  const header = summary.findIndex(row => row.values.some(value => label(value) === 'type de point'))
  const getPoint = columnIndexes(summary[header], pointHeaders)
  const site = identity(summary.slice(0, header), {code, year})
  const points = new Map()
  const referenceNames = new Set()
  const issues = []
  for (const {values, number} of summary.slice(header + 1)) {
    const {point, invalidCoord} = pointFromRow(values, getPoint, site.code)
    const referenceName = point.name.normalize('NFKC').toLowerCase()
    if (!point.name || referenceNames.has(referenceName)) throw new Error(`Nom de point GIDAF absent ou en double à la ligne ${number}`)
    if (!point.flowType) block(point, issues, 'UNKNOWN_POINT_TYPE', number)
    if (invalidCoord) block(point, issues, 'INVALID_COORDINATES', number)
    referenceNames.add(referenceName)
    points.set(point.name, point)
  }
  const [resultHeader, ...results] = readRows(workbook, 'Résultats')
  const getResult = columnIndexes(resultHeader, resultHeaders)
  for (const row of results) {
    const name = text(getResult(row.values, 'Point de surveillance'))
    const point = points.get(name)
    if (!point) throw new Error(`Point GIDAF absent de la synthèse à la ligne ${row.number} : ${name}`)
    addResult(row, getResult, point, year, issues)
  }
  for (const point of points.values()) selectMeasures(point, issues)
  return {...site, points: [...points.values()], issues}
}
