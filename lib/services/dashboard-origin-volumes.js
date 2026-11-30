import createHttpError from 'http-errors'
import {Prisma} from '@prisma/client'
import {prisma} from '../../db/prisma.js'
import {POINT_ORIGIN_LABELS, UNKNOWN_POINT_ORIGIN, UNKNOWN_POINT_ORIGIN_LABEL} from '../constants/point-origins.js'
import {analyticalUsageId, includeAnalyticalUsage} from './analytical-usage.js'
import {COMPLETED_DASHBOARD_SOURCE_SQL, VOLUME_METRIC_TYPE_CODES, getZoneIdsSql} from './dashboard-volume-scope.js'

function pointInZone(zoneIds) {
  return Prisma.sql`p."deletedAt" IS NULL AND EXISTS (
    SELECT 1 FROM "PointPrelevementZone" ppz
    WHERE ppz."pointPrelevementId" = p.id AND ppz."zoneId" IN (${getZoneIdsSql(zoneIds)}))`
}

// Materialize memberships, eligible sources and analytical uses once. Joining
// points and checking rights per observation is costly across a whole territory.
function scopedChunks(zoneIds) {
  return Prisma.sql`
    points_in_scope AS MATERIALIZED (
      SELECT p.id, p.nature, p."flowType" FROM "PointPrelevement" p WHERE ${pointInZone(zoneIds)}
    ), completed_sources AS MATERIALIZED (
      SELECT s.id FROM "Source" s WHERE true ${COMPLETED_DASHBOARD_SOURCE_SQL}
    ), scoped_chunks AS MATERIALIZED (
      SELECT c.id, p.nature::text AS origin, usage.id AS usage_id, COALESCE(c."flowType", p."flowType") AS flow,
        c."calculationStrategy" = 'METER' AS meter,
        CASE WHEN c.metadata->>'nativeTemporal' = 'true' THEN 'Indian/Reunion' ELSE 'UTC' END AS timezone
      FROM points_in_scope p JOIN "Chunk" c ON c."pointPrelevementId" = p.id
      JOIN completed_sources s ON s.id = c."sourceId"
      JOIN "SandreWaterUse" usage ON usage.id = ${analyticalUsageId('c')}
      LEFT JOIN "SandreWaterUse" parent_usage ON parent_usage.id = usage."parentId"
      WHERE c."instructionStatus" <> 'REJECTED'
        AND ${includeAnalyticalUsage('c')} AND usage."dashboardVisible" AND COALESCE(parent_usage."dashboardVisible", true)
        AND usage.code NOT IN ('0','1','17') AND COALESCE(parent_usage.code, '') NOT IN ('0','1','17')
    )`
}

function observationDates() {
  return Prisma.sql`
    CROSS JOIN LATERAL (SELECT CASE WHEN c.meter AND v.frequency = 'irregular' THEN 'Europe/Paris'
      ELSE c.timezone END AS timezone) calendar
    CROSS JOIN LATERAL (SELECT
      (v."periodStart" AT TIME ZONE 'UTC' AT TIME ZONE calendar.timezone)::date AS start_date,
      (GREATEST(v."periodStart", v."periodEnd" - INTERVAL '1 millisecond')
        AT TIME ZONE 'UTC' AT TIME ZONE calendar.timezone)::date AS end_date) dates`
}

async function getOriginCodes(client, zoneIds, flowType) {
  const rows = await client.$queryRaw(Prisma.sql`SELECT DISTINCT p.nature::text AS origin FROM "PointPrelevement" p
    WHERE ${pointInZone(zoneIds)} AND p."flowType"::text = ${flowType}`)
  return rows.map(row => row.origin ?? UNKNOWN_POINT_ORIGIN)
}

async function getMeasuredPeriods(client, zoneIds, year, flowType) {
  // The requested year must fit PostgreSQL's integer type. The observed ranges
  // determine which years are actually available, including historical data.
  const numericYear = Number(year)
  const requestedYear = Number.isInteger(numericYear) && Math.abs(numericYear) <= 2_147_483_647 ? numericYear : null
  // OFFSET 0 keeps the volume index lookup correlated to the eligible chunk.
  // Reuse the resulting observations for the year inventory and both charts.
  const [result] = await client.$queryRaw(Prisma.sql`
    WITH ${scopedChunks(zoneIds)}, observations AS MATERIALIZED (
      SELECT c.origin, c.usage_id, c.flow, v.value, v.frequency, dates.start_date, dates.end_date
      FROM scoped_chunks c CROSS JOIN LATERAL (
        SELECT v.value, v.frequency, v."periodStart", v."periodEnd" FROM "ChunkValue" v
        WHERE v."chunkId" = c.id AND v."metricTypeCode" IN (${Prisma.join(VOLUME_METRIC_TYPE_CODES)})
          AND v."periodEnd" >= v."periodStart" OFFSET 0
      ) v ${observationDates()}
    ), ranges AS MATERIALIZED (
      SELECT DISTINCT EXTRACT(YEAR FROM start_date)::int AS first_year, EXTRACT(YEAR FROM end_date)::int AS last_year
      FROM observations
    ), selection AS (
      SELECT CASE WHEN bool_or(${requestedYear}::int BETWEEN first_year AND last_year)
        THEN ${requestedYear}::int ELSE MAX(last_year) END AS year FROM ranges
    ), bounds AS (
      SELECT make_date(year, 1, 1) AS first_day, make_date(year, 12, 31) AS last_day FROM selection
    ), grouped AS (
      SELECT origin, usage_id,
        CASE WHEN date_trunc('month', start_date) = date_trunc('month', end_date)
          THEN EXTRACT(MONTH FROM start_date)::int END AS month,
        start_date = end_date AND frequency NOT IN ('1 week','1 month','1 quarter','1 year') AS daily,
        GREATEST(start_date, first_day) AS first_date, LEAST(end_date, last_day) AS last_date,
        SUM(value) FILTER (WHERE start_date >= first_day)::float8 AS volume
      FROM observations CROSS JOIN bounds
      WHERE flow = ${flowType}::"PointFlowType" AND start_date <= last_day AND end_date >= first_day
      GROUP BY 1,2,3,4,5,6
    ), period_rows AS (
      SELECT origin, usage.id AS "usageId", usage.code AS "usageCode", usage.label AS "usageLabel",
        usage.mnemonic AS "usageMnemonic", usage.color AS "usageColor", usage.kind AS "usageKind", usage."parentId" AS "usageParentId",
        month, daily, to_char(first_date, 'YYYY-MM-DD') AS start, to_char(last_date, 'YYYY-MM-DD') AS "end", volume
      FROM grouped JOIN "SandreWaterUse" usage ON usage.id = grouped.usage_id
    )
    SELECT year AS "selectedYear", COALESCE((SELECT json_agg(ranges) FROM ranges), '[]') AS ranges,
      COALESCE((SELECT json_agg(period_rows) FROM period_rows), '[]') AS rows FROM selection`)
  // Expand only actual observation intervals; isolated readings can have gaps.
  const years = new Set()
  for (const {first_year: first, last_year: last} of result.ranges) {
    for (let y = first; y <= last; y++) years.add(y)
  }

  return {yearOptions: [...years].sort((a, b) => b - a), selectedYear: result.selectedYear, rows: result.rows}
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
  const empty = {yearOptions: [], selectedYear: null, rows: []}
  const [periods, codes] = zoneIds.length > 0
    ? await Promise.all([getMeasuredPeriods(client, zoneIds, year, flowType), getOriginCodes(client, zoneIds, flowType)])
    : [empty, []]
  return prepareOriginVolumes(codes, periods.rows, {origin, flowType, yearOptions: periods.yearOptions, selectedYear: periods.selectedYear})
}
