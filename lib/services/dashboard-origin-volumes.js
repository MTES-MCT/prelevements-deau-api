import createHttpError from 'http-errors'
import {Prisma} from '@prisma/client'
import {prisma} from '../../db/prisma.js'
import {POINT_ORIGIN_LABELS, UNKNOWN_POINT_ORIGIN, UNKNOWN_POINT_ORIGIN_LABEL} from '../constants/point-origins.js'
import {analyticalUsageId, includeAnalyticalUsage} from './analytical-usage.js'
import {COMPLETED_DASHBOARD_SOURCE_SQL, VOLUME_FLOW_TYPE_SQL, VOLUME_METRIC_TYPE_CODES, getZoneIdsSql} from './dashboard-volume-scope.js'

function pointInZone(zoneIds) {
  return Prisma.sql`p."deletedAt" IS NULL AND EXISTS (
    SELECT 1 FROM "PointPrelevementZone" ppz
    WHERE ppz."pointPrelevementId" = p.id AND ppz."zoneId" IN (${getZoneIdsSql(zoneIds)}))`
}

// The axes, the catalogue of years and the ranking share the same corpus.
// Compute dates in the observation's business calendar before comparing days:
// native Réunion timestamps are UTC instants, as are Paris meter readings.
function scopedObservations(zoneIds, year, flowType) {
  const yearFilter = year === undefined ? Prisma.empty : Prisma.sql`
    AND v."periodStart" < (${String(year + 1) + '-01-01'}::date + INTERVAL '1 day')
    AND v."periodEnd" >= (${String(year) + '-01-01'}::date - INTERVAL '1 day')`
  const flowFilter = flowType ? Prisma.sql`AND ${VOLUME_FLOW_TYPE_SQL} = ${flowType}` : Prisma.empty
  return Prisma.sql`
    SELECT p.nature::text AS origin, usage.id AS "usageId", usage.code AS "usageCode",
      usage.label AS "usageLabel", usage.mnemonic AS "usageMnemonic", usage.color AS "usageColor",
      usage.kind AS "usageKind", usage."parentId" AS "usageParentId", v.value, v.frequency,
      dates.start_at::date AS start_date,
      GREATEST(dates.start_at, dates.end_at - INTERVAL '1 millisecond')::date AS end_date
    FROM "PointPrelevement" p
    JOIN "Chunk" c ON c."pointPrelevementId" = p.id
    JOIN "Source" s ON s.id = c."sourceId"
    JOIN "ChunkValue" v ON v."chunkId" = c.id
    JOIN "SandreWaterUse" usage ON usage.id = ${analyticalUsageId('c')}
    LEFT JOIN "SandreWaterUse" parent_usage ON parent_usage.id = usage."parentId"
    CROSS JOIN LATERAL (SELECT CASE
      WHEN c."calculationStrategy" = 'METER' AND v.frequency = 'irregular' THEN 'Europe/Paris'
      WHEN c.metadata->>'nativeTemporal' = 'true' THEN 'Indian/Reunion'
      ELSE 'UTC' END AS timezone) calendar
    CROSS JOIN LATERAL (SELECT
      v."periodStart" AT TIME ZONE 'UTC' AT TIME ZONE calendar.timezone AS start_at,
      v."periodEnd" AT TIME ZONE 'UTC' AT TIME ZONE calendar.timezone AS end_at) dates
    WHERE ${pointInZone(zoneIds)}
      AND v."metricTypeCode" IN (${Prisma.join(VOLUME_METRIC_TYPE_CODES)})
      AND v."periodEnd" >= v."periodStart"
      AND c."instructionStatus" <> 'REJECTED' ${COMPLETED_DASHBOARD_SOURCE_SQL}
      AND ${includeAnalyticalUsage('c')}
      AND usage."dashboardVisible" AND COALESCE(parent_usage."dashboardVisible", true)
      AND usage.code NOT IN ('0','1','17') AND COALESCE(parent_usage.code, '') NOT IN ('0','1','17')
      ${flowFilter} ${yearFilter}`
}

async function getOriginYears(client, zoneIds) {
  const rows = await client.$queryRaw(Prisma.sql`
    WITH observations AS (${scopedObservations(zoneIds)}), ranges AS (
      SELECT DISTINCT EXTRACT(YEAR FROM start_date)::int AS first_year, EXTRACT(YEAR FROM end_date)::int AS last_year FROM observations
    )
    SELECT DISTINCT year FROM ranges CROSS JOIN LATERAL generate_series(first_year, last_year) year ORDER BY year DESC`)
  return rows.map(row => row.year)
}

async function getOriginCodes(client, zoneIds, flowType) {
  const rows = await client.$queryRaw(Prisma.sql`SELECT DISTINCT p.nature::text AS origin FROM "PointPrelevement" p
    WHERE ${pointInZone(zoneIds)} AND p."flowType"::text = ${flowType}`)
  return rows.map(row => row.origin ?? UNKNOWN_POINT_ORIGIN)
}

async function getMeasuredPeriods(client, zoneIds, year, flowType) {
  const yearStart = String(year) + '-01-01'
  const yearEnd = String(year) + '-12-31'
  // Group before transferring results. A coarse interval spanning months is never
  // apportioned; its full volume belongs to the year of its start exactly once.
  return client.$queryRaw(Prisma.sql`
    WITH observations AS (${scopedObservations(zoneIds, year, flowType)}), classified AS (
      SELECT *, CASE WHEN date_trunc('month', start_date) = date_trunc('month', end_date)
        THEN EXTRACT(MONTH FROM start_date)::int END AS month,
        start_date = end_date AND frequency NOT IN ('1 week','1 month','1 quarter','1 year') AS daily
      FROM observations WHERE start_date <= ${yearEnd}::date AND end_date >= ${yearStart}::date
    )
    SELECT origin, "usageId", "usageCode", "usageLabel", "usageMnemonic", "usageColor", "usageKind", "usageParentId",
      month, daily, to_char(GREATEST(start_date, ${yearStart}::date), 'YYYY-MM-DD') AS start,
      to_char(LEAST(end_date, ${yearEnd}::date), 'YYYY-MM-DD') AS "end",
      SUM(value) FILTER (WHERE start_date >= ${yearStart}::date)::float8 AS volume
    FROM classified GROUP BY 1,2,3,4,5,6,7,8,9,10,11,12
    ORDER BY start, "end", "usageCode"`)
}

// Explicit codes keep the same colour when a territory or the catalogue changes.
const colors = {
  COURS_EAU: '#000091', SOURCE: '#9251ac', COMPENSATION: '#006a65',
  CANAL_DIRECT: '#a25400', CANAL_REPRISE: '#0078a1', CANAL_SIPHON: '#b34074',
  NAPPE_ACCOMPAGNEMENT_ETUDE: '#586f22', NAPPE_ACCOMPAGNEMENT_TAMPON: '#7a4526',
  NAPPE_DECONNECTEE_BRGM: '#365f9a', NAPPE_DECONNECTEE_NON_BRGM: '#a32837', NAPPE_PROFONDE: '#597651',
  PLAN_EAU: '#6540a5', AEP: '#007868', RESEAU_HYDROELECTRIQUE: '#a84912',
  DRAIN: '#595b9e', NAPPE: '#855c01', NAPPE_ACCOMPAGNEMENT: '#445568'
}

function availableOrigins(codes) {
  return [...new Set(codes)].map(code => ({
    code, label: POINT_ORIGIN_LABELS[code] ?? UNKNOWN_POINT_ORIGIN_LABEL, color: colors[code] ?? '#666666'
  })).sort((a, b) => {
    if (a.code === b.code) return 0
    if (a.code === UNKNOWN_POINT_ORIGIN) return 1
    if (b.code === UNKNOWN_POINT_ORIGIN) return -1
    return a.label.localeCompare(b.label, 'fr') || a.code.localeCompare(b.code)
  })
}

function dateSeries(values) {
  return [...values].sort(([a], [b]) => a.localeCompare(b)).map(([date, volume]) => ({date, volume}))
}

function addVolume(map, key, volume) {
  map.set(key, (map.get(key) ?? 0) + volume)
}

function mergeCoarsePeriods(periods) {
  const merged = []
  for (const {start, end} of periods.sort((a, b) => a.start.localeCompare(b.start))) {
    const last = merged.at(-1)
    if (last && start <= last.end) {
      if (end > last.end) last.end = end
    } else {
      merged.push({start, end})
    }
  }

  return merged
}

export function prepareOriginVolumes(codes, rows, {origin, flowType, selectedYear, yearOptions}) {
  // Historical flows can differ from the current flow assigned to their point.
  const originOptions = availableOrigins([...codes, ...rows.map(row => row.origin ?? UNKNOWN_POINT_ORIGIN)])
  const rowsByOrigin = Map.groupBy(rows, row => row.origin ?? UNKNOWN_POINT_ORIGIN)
  const totals = new Map()
  const byOrigin = originOptions.map(({code}) => {
    const months = new Map()
    const days = new Map()
    const coarsePeriods = []
    let volumeWithoutMonthlyDetail = null
    for (const row of rowsByOrigin.get(code) ?? []) {
      if (!row.daily) coarsePeriods.push({start: row.start, end: row.end})
      if (row.volume === null) continue
      addVolume(totals, code, row.volume)
      if (row.month === null) {
        volumeWithoutMonthlyDetail = (volumeWithoutMonthlyDetail ?? 0) + row.volume
      } else {
        addVolume(months, row.start.slice(0, 7) + '-01', row.volume)
      }

      if (row.daily) addVolume(days, row.start, row.volume)
    }

    return {code, months: dateSeries(months), days: dateSeries(days), coarsePeriods: mergeCoarsePeriods(coarsePeriods), volumeWithoutMonthlyDetail}
  })

  const ranked = originOptions.filter(option => option.code !== UNKNOWN_POINT_ORIGIN)
    .sort((a, b) => (totals.get(b.code) ?? 0) - (totals.get(a.code) ?? 0))
  const selectedOrigin = originOptions.some(option => option.code === origin) ? origin : ranked[0]?.code ?? originOptions[0]?.code ?? null
  const usages = new Map()
  for (const row of rowsByOrigin.get(selectedOrigin) ?? []) {
    if (row.volume === null) continue
    const key = `${row.month}/${row.usageId}`
    const existing = usages.get(key)
    if (existing) existing.volume += row.volume
    else usages.set(key, {...row, flowType, volume: row.volume})
  }

  return {originOptions, byOrigin, selectedOrigin, flowType, selectedYear, yearOptions, usageRows: [...usages.values()]}
}

export async function getOriginDashboardVolumes(zoneIds, {origin, flowType = 'PRELEVEMENT', year}, {client = prisma} = {}) {
  if (typeof origin !== 'string' || (origin !== 'auto' && origin !== UNKNOWN_POINT_ORIGIN && !Object.hasOwn(POINT_ORIGIN_LABELS, origin))) {
    throw createHttpError(400, 'Origine de prélèvement ou de rejet invalide.')
  }

  if (!['PRELEVEMENT', 'REJET'].includes(flowType)) throw createHttpError(400, 'Type de flux invalide.')
  const [yearOptions, codes] = zoneIds.length > 0
    ? await Promise.all([getOriginYears(client, zoneIds), getOriginCodes(client, zoneIds, flowType)])
    : [[], []]
  const selectedYear = yearOptions.includes(Number(year)) ? Number(year) : yearOptions[0] ?? null
  const rows = selectedYear === null ? [] : await getMeasuredPeriods(client, zoneIds, selectedYear, flowType)
  return prepareOriginVolumes(codes, rows, {origin, flowType, yearOptions, selectedYear})
}
