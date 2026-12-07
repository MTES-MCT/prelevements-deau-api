import {createHash} from 'node:crypto'
import {writeFile} from 'node:fs/promises'
import path from 'node:path'
import ExcelJS from 'exceljs'
import {Prisma} from '@prisma/client'

const actionLabels = {
  created: 'À créer', matched: 'Déjà présent', unchanged: 'Inchangé', updated: 'À actualiser',
  blocked: 'Conflit', skipped: 'Écarté'
}
const statusLabels = {
  ok: 'Fichier reçu', 'no-analysis': 'Aucune analyse validée', 'unknown-site': 'Établissement inconnu de GIDAF',
  error: 'Erreur technique', invalid: 'Fichier invalide'
}

function increment(counts, key) {
  if (key) counts[key] = (counts[key] ?? 0) + 1
}

function countResults(rows) {
  const counts = {statuses: {}, establishments: {}, points: {}, exploitations: {}, measures: {}, details: 0, errors: 0}
  for (const row of rows) {
    increment(counts.statuses, row.status)
    if (row.error) counts.errors++
    increment(counts.establishments, row.establishment?.action)
    for (const point of row.points ?? []) {
      increment(counts.points, point.action)
      increment(counts.exploitations, point.exploitationAction)
    }
    for (const measure of row.measures ?? []) increment(counts.measures, measure.action)
    counts.details += row.detail?.length ?? 0
  }
  return counts
}

async function readWorkbook(file, site, year, entry, parse) {
  if (!['ok', 'no-analysis', 'unknown-site'].includes(file.status)) throw new Error(file.message || 'Échec de téléchargement.')
  if (file.status !== 'ok') return null
  entry.sha256 = createHash('sha256').update(file.buffer).digest('hex')
  try {
    const workbook = await parse(file.buffer, {code: site.code, year})
    entry.sourcePoints = workbook.points.map(({measures, detail, ...point}) => ({
      ...point, measurements: measures.length, details: detail.length
    }))
    entry.detail = workbook.points.flatMap(point => point.detail.map(detail => ({point: point.name, ...detail})))
    entry.workbookIssues = workbook.issues
    return workbook
  } catch (error) {
    entry.status = 'invalid'
    throw error
  }
}

export async function runGidafPilot({discovery, database, year, apply, fetchGidafWorkbook, parseGidafWorkbook, reconcile, onProgress}) {
  const {sites, departments, zone, issues} = discovery
  const bySiret = new Map()
  for (const site of sites) {
    if (!site.siret) continue
    const codes = bySiret.get(site.siret) ?? []
    codes.push(site.code)
    bySiret.set(site.siret, codes)
  }
  const rows = []
  // Only network reads are parallel. Reconciliation follows discovery order,
  // so two establishments that share a SIRET can see earlier committed writes.
  for (let offset = 0; offset < sites.length; offset += 3) {
    const group = sites.slice(offset, offset + 3)
    const downloads = await Promise.all(group.map(async site => {
      try {
        return await fetchGidafWorkbook(site.code, year)
      } catch (error) {
        return {status: 'error', message: error.message}
      }
    }))
    for (const [index, site] of group.entries()) {
      const file = downloads[index]
      const entry = {site, status: file.status}
      rows.push(entry)
      let workbook = null
      try {
        workbook = await readWorkbook(file, site, year, entry, parseGidafWorkbook)
      } catch (error) {
        entry.error = error.message
      }
      // Géorisques identifies an establishment independently of its annual GIDAF file.
      try {
        const shared = bySiret.get(site.siret) ?? []
        Object.assign(entry, await reconcile({site: {...site, sharedSiretCodes: shared.length > 1 ? shared : []}, workbook, zoneId: zone.id, year, apply}))
      } catch (error) {
        entry.error = [entry.error, error.message].filter(Boolean).join(' | ')
      }
      onProgress?.(rows.length, sites.length)
    }
  }
  return {
    database, zone, year, mode: apply ? 'apply' : 'dry-run', generatedAt: new Date().toISOString(),
    departments, discoveryIssues: issues, summary: countResults(rows), sites: rows
  }
}

const reasons = {
  METER_NOT_IDENTIFIED: 'Aucun compteur PE correspondant sur cette exploitation',
  AMBIGUOUS_METER: 'Plusieurs compteurs correspondent',
  AGGREGATE_METER_OVERLAP: 'Le fichier contient un total du point et un volume par compteur sur la même période',
  METER_ALIAS_OVERLAP: 'Deux identifiants désignent le même compteur sur des périodes qui se recouvrent',
  UNKNOWN_POINT_FLOW_OR_WATER_BODY: 'Sens du flux ou milieu du point à vérifier',
  METER_NOT_FOUND: 'Compteur introuvable pour ce point et cette exploitation',
  AMBIGUOUS_POINT_LABEL: 'Plusieurs libellés de points trop proches pour un rapprochement automatique',
  POINT_BSS_REQUIRES_MATCH: 'Même code BSS. Vérifier le point physique.',
  POINT_ALIAS_REQUIRES_MATCH: 'Un point PE porte un nom proche. Vérifier s’il s’agit du même point.',
  POINT_ALREADY_LINKED_TO_OTHER_KEY: 'Le point PE est déjà associé à un autre point GIDAF',
  'missing-or-invalid-siret': 'SIRET absent ou invalide dans Géorisques',
  'missing-company-name': 'Raison sociale absente dans Géorisques',
  'missing-or-invalid-coordinates': 'Coordonnées absentes ou invalides. Appartenance au périmètre indéterminée.',
  'invalid-code-aiot': 'Code établissement invalide',
  'ambiguous-code-aiot': 'Fiches Géorisques contradictoires pour ce code',
  DAILY_AVERAGE: 'Moyenne en m³/j conservée pour information',
  COVERED_BY_MONTH: 'Valeur journalière déjà comprise dans le total mensuel',
  MISSING_METER: 'Index sans identifiant de compteur',
  DUPLICATE_POINT_NAME: 'Libellé de point en double pour cet établissement',
  OTHER_SOURCE_OVERLAP: 'La période est déjà couverte par une autre source dans PE',
  SAME_VALUE_FROM_OTHER_SOURCE: 'Cette même valeur existe déjà dans PE',
  INCOMPLETE_PERIOD_REPLACEMENT: 'La nouvelle période ne couvre pas entièrement celle à remplacer',
  SAME_PDO_VALUE: 'Valeur GIDAF déjà à jour',
  PDO_REVISION: 'Valeur corrigée par GIDAF',
  NEW_VALUE: 'Nouvelle mesure',
  OUTSIDE_EXPLOITATION_PERIOD: 'Mesure hors période de validité de l’exploitation',
  GIDAF_SIRET_CONFLICT: 'Les SIRET de Géorisques et de GIDAF divergent',
  UNRELIABLE_POINT_SERIES: 'La série contient des valeurs à vérifier',
  UNKNOWN_PARAMETER: 'Paramètre hors volumes et index reconnus',
  UNKNOWN_POINT_TYPE: 'Type de point inconnu',
  INVALID_COORDINATES: 'Coordonnées GIDAF invalides',
  INVALID_PERIOD: 'Période de mesure invalide',
  OUTSIDE_YEAR: 'Période de mesure hors année demandée',
  INVALID_VALUE: 'Valeur invalide',
  UNSUPPORTED_UNIT: 'Unité non prise en charge',
  DUPLICATE: 'Ligne en double',
  CONFLICTING_VALUES: 'Valeurs contradictoires dans le fichier',
  OVERLAPPING_PERIODS: 'Périodes GIDAF qui se chevauchent',
  ESTABLISHMENT_IDENTITY_CONFLICT: 'Plusieurs identités possibles ou données contradictoires',
  SHARED_SIRET_REQUIRES_MATCH: 'SIRET partagé entre plusieurs codes établissement',
  POINT_IDENTITY_CONFLICT: 'Rapprochement du point à vérifier',
  POINT_COORDINATE_CONFLICT: 'Les coordonnées du point PE et du point GIDAF divergent',
  AMBIGUOUS_ZONES: 'Plusieurs périmètres possibles pour ce point',
  EXPLOITATION_AMBIGUOUS_OR_INACTIVE: 'Exploitation ambiguë ou inactive',
  FLOW_CONFLICT: 'Sens du flux incohérent',
  PARAMETER_CONFLICT: 'Paramètre incompatible avec le point'
}

function explain(reason) {
  return reasons[reason] ?? reason ?? ''
}

function describeIssues(issues) {
  return (issues ?? []).map(issue => typeof issue === 'string' ? issue : issue.message ?? explain(issue.reason ?? issue.code)).join(' | ')
}

function label(action, apply) {
  if (apply && action === 'created') return 'Créé'
  if (apply && action === 'updated') return 'Actualisé'
  return actionLabels[action] ?? action
}

// Previously published values may appear against several new rows when a monthly
// total becomes daily values. Subtract each replaced measurement only once.
export function volumeImpact(measures) {
  const prior = new Map()
  let incoming = new Prisma.Decimal(0)
  for (const row of measures) {
    if (row.metric !== 'volume' || !['created', 'updated'].includes(row.action)) continue
    incoming = incoming.plus(row.gidafValue)
    for (const old of row.peValues) prior.set(old.id, old.value)
  }
  const replaced = [...prior.values()].reduce((sum, value) => sum.plus(value), new Prisma.Decimal(0))
  return {incoming: incoming.toNumber(), replaced: replaced.toNumber(), difference: incoming.minus(replaced).toNumber()}
}

function inputStatistics(sites) {
  const sources = new Map()
  const details = {}
  let indexCount = 0
  for (const row of sites) {
    const points = new Map((row.sourcePoints ?? []).map(point => [`${row.site.code} - ${point.name}`, point]))
    for (const observation of row.detail ?? []) increment(details, observation.reason)
    for (const measure of row.measures ?? []) {
      if (measure.metric === 'index') {
        indexCount++
        continue
      }
      const point = points.get(measure.point)
      const kind = point?.flowType === 'REJET' ? 'Rejets' : point?.nature === 'AEP' ? 'Eau du réseau' : 'Prélèvements directs'
      const stats = sources.get(kind) ?? {count: 0, volume: new Prisma.Decimal(0)}
      stats.count++
      stats.volume = stats.volume.plus(measure.gidafValue)
      sources.set(kind, stats)
    }
  }
  const lines = [['Points dans les fichiers annuels', sites.reduce((sum, row) => sum + (row.sourcePoints?.length ?? 0), 0)],
    ['Index de compteur exploitables dans les fichiers', indexCount]]
  for (const [kind, {count, volume}] of sources) {
    lines.push([`${kind} · nombre de volumes GIDAF`, count], [`${kind} · volume source en m³`, volume.toNumber()])
  }
  for (const [reason, count] of Object.entries(details)) lines.push([explain(reason), count])
  return lines
}

function establishmentRow(row, apply, year) {
  const {code} = row.site
  const stats = countResults([row])
  const summarize = counts => Object.entries(counts).map(([action, count]) => `${label(action, apply)} · ${count}`).join(' / ')
  const impact = volumeImpact(row.measures ?? [])
  return [code, row.establishment?.siret || row.site.siret, row.site.name, statusLabels[row.status] ?? row.status,
    label(row.establishment?.action, apply), summarize(stats.points), summarize(stats.exploitations), summarize(stats.measures),
    impact.replaced, impact.incoming, impact.difference, [row.error, explain(row.establishment?.reason), describeIssues(row.issues), describeIssues(row.workbookIssues)].filter(Boolean).join(' | '),
    row.status === 'ok' ? {text: 'Ouvrir le fichier', hyperlink: `https://gidaf.developpement-durable.gouv.fr/api/partenaires/etablissements/${code}/PDO/${year}`} : '']
}

function pointRow(row, point, apply) {
  const {code} = row.site
  const raw = row.sourcePoints?.find(p => p.name === point.name || `${code} - ${p.name}` === point.name)
  const reason = [explain(point.reason), Number.isFinite(point.distanceMetres) && `Distance entre les coordonnées : ${point.distanceMetres} m`].filter(Boolean).join(' ')
  return [code, point.name, point.pointId, label(point.action, apply), label(point.exploitationAction, apply),
    reason, raw?.flowType === 'REJET' ? 'Rejet' : raw?.flowType === 'PRELEVEMENT' ? 'Prélèvement' : '',
    raw?.nature === 'AEP' ? 'Réseau d’eau potable' : waterBodyLabels[raw?.waterBodyType], raw?.longitude, raw?.latitude]
}

const waterBodyLabels = {SOUTERRAIN: 'Eaux souterraines', SUPERFICIELLE: 'Eaux superficielles', TRANSITION: 'Eaux de transition'}
const metricLabels = {volume: 'Volume', index: 'Index'}
const displayUnit = unit => unit?.replace('m3', 'm³')

export async function saveReport(directory, report) {
  const apply = report.mode === 'apply'
  const sites = [['Code établissement', 'SIRET', 'Établissement', 'Réponse GIDAF', 'Préleveur', 'Points', 'Exploitations', 'Mesures', 'Volume PE à remplacer (m³)', 'Volume à enregistrer (m³)', 'Variation (m³)', 'À examiner', 'Fichier annuel GIDAF']]
  const points = [['Code établissement', 'Point GIDAF', 'Identifiant PE', 'Décision point', 'Décision exploitation', 'Motif', 'Sens', 'Origine', 'Longitude', 'Latitude']]
  const measures = [['Code établissement', 'Point', 'Indicateur', 'Début', 'Fin', 'Unité', 'Valeur GIDAF', 'Valeurs PE sur la période', 'Décision', 'Motif']]
  for (const row of report.sites) {
    const code = row.site.code
    sites.push(establishmentRow(row, apply, report.year))
    for (const point of row.points ?? []) {
      points.push(pointRow(row, point, apply))
    }
    for (const m of row.measures ?? []) {
      const previous = (m.peValues ?? []).map(v => `${v.value} ${v.unit ?? ''} (${v.start} – ${v.end}, ${v.source})`).join(' | ')
      measures.push([code, m.point, metricLabels[m.metric] ?? m.metric, m.start, m.end, displayUnit(m.unit), Number(m.gidafValue), previous, label(m.action, apply), explain(m.reason)])
    }
    for (const d of row.detail ?? []) {
      measures.push([code, `${code} - ${d.point}`, metricLabels[d.type] ?? d.parameter, d.start, d.end, displayUnit(d.unit), d.value, '', 'Détail source', explain(d.reason)])
    }
  }
  const workbook = new ExcelJS.Workbook()
  const summary = [
    ['Simulation ou import', apply ? 'Import appliqué' : 'Simulation en lecture seule'],
    ['Zone', report.zone.name], ['Code zone', report.zone.code], ['Année', report.year],
    ['Base', report.database], ['ICPE dans la zone', report.sites.length]
  ]
  for (const [status, count] of Object.entries(report.summary.statuses)) summary.push([statusLabels[status] ?? status, count])
  summary.push(...inputStatistics(report.sites))
  for (const [group, title] of Object.entries({establishments: 'Préleveurs', points: 'Points', exploitations: 'Exploitations', measures: 'Mesures'})) {
    for (const [action, count] of Object.entries(report.summary[group])) summary.push([`${title} · ${label(action, apply)}`, count])
  }
  const impact = volumeImpact(report.sites.flatMap(row => row.measures ?? []))
  summary.push(['Volume PE à remplacer (m³)', impact.replaced], ['Volume à enregistrer (m³)', impact.incoming], ['Variation (m³)', impact.difference])
  addSheet(workbook, 'Bilan', [['Indicateur', 'Résultat'], ...summary], [66, 42])
  addSheet(workbook, 'Établissements', sites, [19, 20, 42, 30, 20, 32, 32, 42, 26, 26, 18, 72, 26])
  addSheet(workbook, 'Points', points, [19, 55, 39, 20, 22, 56, 20, 22, 18, 18])
  addSheet(workbook, 'Mesures', measures, [19, 48, 30, 15, 15, 12, 19, 54, 18, 60])
  addSheet(workbook, 'Recensement', [
    ['Code établissement', 'Département', 'Contrôle Géorisques'],
    ...report.discoveryIssues.map(issue => [issue.code, issue.department, explain(issue.reason)])
  ], [20, 16, 60])
  const files = [
    ['bilan.json', JSON.stringify(report, null, 2)],
    ['bilan.xlsx', await workbook.xlsx.writeBuffer()]
  ]
  await Promise.all(files.map(([name, content]) => writeFile(path.join(directory, name), content, {mode: 0o600, flag: 'wx'})))
}

function addSheet(workbook, name, rows, widths) {
  const sheet = workbook.addWorksheet(name, {
    views: [{state: 'frozen', ySplit: 1}],
    pageSetup: {paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0}
  })
  sheet.pageSetup.printTitlesRow = '1:1'
  sheet.addRows(rows)
  widths.forEach((width, index) => { sheet.getColumn(index + 1).width = width })
  sheet.autoFilter = {from: {row: 1, column: 1}, to: {row: rows.length, column: widths.length}}
  const header = sheet.getRow(1)
  header.font = {bold: true, color: {argb: 'FFFFFFFF'}}
  header.fill = {type: 'pattern', pattern: 'solid', fgColor: {argb: 'FF24476A'}}
  header.height = 24
}
