import {Buffer} from 'node:buffer'
import {performance} from 'node:perf_hooks'
import process from 'node:process'

import createHttpError from 'http-errors'
import {Prisma} from '@prisma/client'

import {prisma} from '../../db/prisma.js'
import {UNKNOWN_POINT_ORIGIN} from '../constants/point-origins.js'
import {METRIC_TYPE_CODES} from '../constants/metric-type-codes.js'
import {ZONE_PERMISSION_CODES, sortZonePermissions} from '../constants/zone-permissions.js'
import {declarantPointAccessWhere, getCoordsByPointIds} from '../models/point-prelevement.js'
import {parseMissingPointFilters, readMissingPointPage} from '../services/dashboard-missing-points.js'
import {startDashboardStatisticsRequest} from '../services/dashboard-statistics-cache.js'
import {getOriginDashboardVolumes} from '../services/dashboard-origin-volumes.js'
import {COMPLETED_DASHBOARD_SOURCE_SQL, DASHBOARD_SOURCE_STATUS, DASHBOARD_SOURCE_TYPES, VOLUME_FLOW_TYPE_SQL, VOLUME_METRIC_TYPE_CODES, getZoneIdsSql} from '../services/dashboard-volume-scope.js'
import {serializeWaterUse} from '../services/sandre-water-uses.js'
import {getExploitationWaterUses} from '../services/exploitation-usages.js'
import {activeInstructorZoneWhere} from '../services/zone-permissions.js'
import {resourceIdSchema} from '../validation/resource-id.js'
import {getDashboardMapCapabilities, getDashboardMapPointScope} from '../services/dashboard-map-access.js'
import {CHUNK_VALUE_SUMMARY_VERSION} from '../services/chunk-value-summaries.js'
import {nativeBusinessDateBoundary} from '../util/native-temporal.js'
import {withRequestPerformancePhase} from '../util/request-performance.js'
import {
  getDeclarationPeriodKey,
  getDeclarationPeriodStart,
  getMonthStart,
  getNextDeclarationPeriodStart,
  getNextWeekStart,
  parseDeclarationPeriodKey,
  parseDeclarationPeriodType
} from '../util/declaration-periods.js'

export {DASHBOARD_SOURCE_TYPES}

const LEGACY_WATER_BODY_TYPE_REPLACEMENTS = {
  SURFACE: 'SUPERFICIELLE'
}
const WATER_BODY_TYPE_VALUES = ['SUPERFICIELLE', 'SOUTERRAIN', 'TRANSITION']
const WATER_BODY_TYPES = new Set(WATER_BODY_TYPE_VALUES)
const NO_WATER_BODY_TYPES_SENTINEL = '__none__'
const VOLUME_MONTH_SHORT_LABELS = [
  'jan',
  'fév',
  'mar',
  'avr',
  'mai',
  'jun',
  'jul',
  'aoû',
  'sep',
  'oct',
  'nov',
  'déc'
]
const VOLUME_CHART_METRICS = [
  {
    key: 'withdrawn',
    metricTypeCode: METRIC_TYPE_CODES.VOLUME,
    flowType: 'PRELEVEMENT',
    title: 'Volumes prélevés par usage'
  },
  {
    key: 'discharged',
    metricTypeCode: METRIC_TYPE_CODES.VOLUME,
    flowType: 'REJET',
    title: 'Volumes rejetés par usage'
  }
]
const NATIVE_INTERVAL_SQL = Prisma.sql`(c.metadata->>'nativeTemporal' = 'true')`
const NATIVE_START_SQL = Prisma.sql`(v."periodStart" AT TIME ZONE 'UTC' AT TIME ZONE 'Indian/Reunion')`
const NATIVE_END_SQL = Prisma.sql`(GREATEST(v."periodStart", v."periodEnd" - INTERVAL '1 millisecond') AT TIME ZONE 'UTC' AT TIME ZONE 'Indian/Reunion')`
const EXACT_METER_INTERVAL_SQL = Prisma.sql`(c."calculationStrategy" = 'METER' AND v.frequency = 'irregular')`
const parisCalendarHour = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Paris', hour: '2-digit', hourCycle: 'h23'
})

function parisPeriodStart(date) {
  // Paris changes offset after midnight; UTC midnight is still on the same
  // Paris calendar day and gives the offset of that day's local midnight.
  return new Date(date.getTime() - Number(parisCalendarHour.format(date)) * 3600000)
}

// ChunkValue timestamps contain UTC instants. Meter intervals are half-open and
// apportioned by elapsed seconds over Paris calendar months, including DST.
// Ordinary sources keep their historical attribution to periodStart's month.
export function buildDashboardVolumeMonthProjection(selectedYear) {
  return Prisma.sql`
    CROSS JOIN LATERAL (
      SELECT EXTRACT(MONTH FROM v."periodStart")::int AS month, v.value AS volume
      WHERE NOT ${EXACT_METER_INTERVAL_SQL}
        AND NOT COALESCE(${NATIVE_INTERVAL_SQL}, false)
        AND v."periodStart" >= ${`${selectedYear}-01-01`}::date
        AND v."periodStart" < ${`${selectedYear + 1}-01-01`}::date
      UNION ALL
      SELECT CASE WHEN date_trunc('month', ${NATIVE_START_SQL}) = date_trunc('month', ${NATIVE_END_SQL})
        THEN EXTRACT(MONTH FROM ${NATIVE_START_SQL})::int ELSE NULL END AS month, v.value AS volume
      WHERE ${NATIVE_INTERVAL_SQL}
        AND ${NATIVE_START_SQL} >= ${`${selectedYear}-01-01`}::date
        AND ${NATIVE_START_SQL} < ${`${selectedYear + 1}-01-01`}::date
      UNION ALL
      SELECT EXTRACT(MONTH FROM calendar.month)::int AS month,
        v.value * EXTRACT(EPOCH FROM (
          LEAST(v."periodEnd", bounds."end") - GREATEST(v."periodStart", bounds.start)
        )) / NULLIF(EXTRACT(EPOCH FROM (v."periodEnd" - v."periodStart")), 0) AS volume
      FROM generate_series(${`${selectedYear}-01-01`}::timestamp, ${`${selectedYear}-12-01`}::timestamp, INTERVAL '1 month') calendar(month)
      CROSS JOIN LATERAL (
        SELECT (calendar.month AT TIME ZONE 'Europe/Paris') AT TIME ZONE 'UTC' AS start,
          ((calendar.month + INTERVAL '1 month') AT TIME ZONE 'Europe/Paris') AT TIME ZONE 'UTC' AS "end"
      ) bounds
      WHERE ${EXACT_METER_INTERVAL_SQL}
        AND v."periodEnd" > v."periodStart"
        AND v."periodStart" < bounds."end" AND v."periodEnd" > bounds.start
    ) volume_period
  `
}

function roundDuration(duration) {
  return Math.round(duration * 10) / 10
}

function createDashboardPerfLogger() {
  const enabled = process.env.DASHBOARD_PERF_LOG === '1'
  const startedAt = performance.now()
  const timings = []

  return {
    async time(label, action) {
      if (!enabled) {
        return action()
      }

      const stepStartedAt = performance.now()

      try {
        return await action()
      } finally {
        timings.push({
          label,
          durationMs: roundDuration(performance.now() - stepStartedAt)
        })
      }
    },
    log(payload) {
      if (!enabled) {
        return
      }

      const payloadBytes = Buffer.byteLength(JSON.stringify(payload))

      console.log('[dashboard] territory perf', JSON.stringify({
        durationMs: roundDuration(performance.now() - startedAt),
        payloadBytes,
        pointsCount: payload.points?.length ?? 0,
        scope: payload.scope,
        timings,
        zonesCount: payload.zones.length
      }))
    }
  }
}

function splitZoneCodes(value) {
  const values = Array.isArray(value) ? value : [value]

  return [
    ...new Set(
      values
        .flatMap(item => String(item ?? '').split(','))
        .map(item => item.trim())
        .filter(Boolean)
    )
  ]
}

function compareUsageCodes(a, b) {
  return String(a.usage?.code ?? '').localeCompare(String(b.usage?.code ?? ''), 'fr', {
    numeric: true,
    sensitivity: 'base'
  })
}

function parseYear(value) {
  const year = Number(Array.isArray(value) ? value[0] : value)
  const currentYear = new Date().getUTCFullYear()

  if (!Number.isInteger(year) || year < 2000 || year > currentYear) {
    return null
  }

  return year
}

export function parseDashboardIncludePoints(value) {
  if (value === undefined) {
    return true
  }

  const normalizedValue = Array.isArray(value) ? value[0] : value
  if (normalizedValue === true || normalizedValue === 'true') {
    return true
  }

  if (normalizedValue === false || normalizedValue === 'false') {
    return false
  }

  throw createHttpError(400, 'Le paramètre includePoints doit être un booléen.')
}

const DASHBOARD_SECTIONS = ['context', 'metrics', 'registeredPrelevements', 'volumesByUsage']

export function parseDashboardSections(value) {
  if (value === undefined) return new Set(DASHBOARD_SECTIONS)

  const sections = (Array.isArray(value) ? value : [value])
    .flatMap(item => String(item).split(','))
    .map(item => item.trim())
  if (sections.length === 0 || sections.some(section => !DASHBOARD_SECTIONS.includes(section))) {
    throw createHttpError(400, `Le paramètre sections doit contenir : ${DASHBOARD_SECTIONS.join(', ')}.`)
  }
  return new Set(sections)
}

export function parseDashboardMapScope(value) {
  const normalizedValue = Array.isArray(value) ? value[0] : value
  const scope = normalizedValue ?? 'territory'

  if (scope !== 'territory' && scope !== 'activity') {
    throw createHttpError(400, 'Le paramètre scope doit valoir territory ou activity.')
  }

  return scope
}

function parseWaterBodyTypes(...values) {
  const hasFilter = values.some(value => value !== undefined)
  const rawValues = values
    .flatMap(value => Array.isArray(value) ? value : [value])
    .flatMap(value => String(value ?? '').split(','))
    .map(value => value.trim())
    .filter(Boolean)

  if (!hasFilter) {
    return null
  }

  if (rawValues.includes(NO_WATER_BODY_TYPES_SENTINEL)) {
    return []
  }

  return [
    ...new Set(
      rawValues
        .map(value => LEGACY_WATER_BODY_TYPE_REPLACEMENTS[value] ?? value)
        .filter(value => WATER_BODY_TYPES.has(value))
    )
  ]
}

function capitalize(value) {
  return value ? `${value.charAt(0).toUpperCase()}${value.slice(1)}` : value
}

const monthFormatter = new Intl.DateTimeFormat('fr-FR', {
  month: 'long',
  timeZone: 'UTC',
  year: 'numeric'
})
const weekStartFormatter = new Intl.DateTimeFormat('fr-FR', {
  day: 'numeric',
  month: 'short',
  timeZone: 'UTC'
})
const weekEndFormatter = new Intl.DateTimeFormat('fr-FR', {
  day: 'numeric',
  month: 'short',
  timeZone: 'UTC',
  year: 'numeric'
})

function serializeMonthOption(monthKey) {
  return {
    value: monthKey,
    label: capitalize(monthFormatter.format(getMonthStart(monthKey)))
  }
}

function serializeWeekOption(weekKey) {
  const start = getDeclarationPeriodStart('week', weekKey)
  const end = new Date(getNextWeekStart(weekKey).getTime() - (24 * 60 * 60 * 1000))
  const week = Number(weekKey.slice(6, 8))

  return {
    value: weekKey,
    label: `Semaine ${week} (${weekStartFormatter.format(start)} - ${weekEndFormatter.format(end)})`
  }
}

function serializeDeclarationPeriodOption(periodType, periodKey) {
  return periodType === 'week'
    ? serializeWeekOption(periodKey)
    : serializeMonthOption(periodKey)
}

function serializeVolumeMonth(year, month) {
  const monthKey = `${year}-${String(month).padStart(2, '0')}`

  return {
    month,
    monthKey,
    label: monthFormatter.format(getMonthStart(monthKey)),
    shortLabel: `${VOLUME_MONTH_SHORT_LABELS[month - 1]} ${year}`,
    total: 0,
    usages: []
  }
}

function getRootUsage(usage) {
  if (usage?.kind === 'SUB_USAGE' && usage.parent) {
    return usage.parent
  }

  return usage
}

function getWaterBodyTypesSql(waterBodyTypes) {
  if (waterBodyTypes === null) {
    return Prisma.empty
  }

  if (waterBodyTypes.length === 0) {
    return Prisma.sql`AND false`
  }

  return Prisma.sql`AND p."waterBodyType" IN (${Prisma.join(waterBodyTypes.map(waterBodyType => Prisma.sql`${waterBodyType}::"WaterBodyType"`))})`
}

function getVisibleUsageSql() {
  return Prisma.sql`AND COALESCE(parent_usage."dashboardVisible", usage."dashboardVisible") = true`
}

function serializeUsageFromVolumeRow(row) {
  return {
    id: row.usageId,
    code: row.usageCode,
    kind: row.usageKind ?? 'USAGE',
    parentId: row.usageParentId ?? null,
    mnemonic: row.usageMnemonic ?? null,
    label: row.usageLabel,
    definition: null,
    status: null,
    color: row.usageColor,
    dashboardVisible: true
  }
}

function addPointToUsage(pointIdsByUsageId, usagesById, usage, pointPrelevementId) {
  const rootUsage = getRootUsage(usage)

  if (!rootUsage?.id || !pointPrelevementId || rootUsage.dashboardVisible === false) {
    return null
  }

  if (!pointIdsByUsageId.has(rootUsage.id)) {
    pointIdsByUsageId.set(rootUsage.id, new Set())
  }

  pointIdsByUsageId.get(rootUsage.id).add(pointPrelevementId)

  if (!usagesById.has(rootUsage.id)) {
    usagesById.set(rootUsage.id, serializeWaterUse(rootUsage))
  }

  return rootUsage.id
}

function getPointDashboardUsages(point, declarantUserIds = null) {
  const declarantUserIdsSet = declarantUserIds ? new Set(declarantUserIds) : null
  const usagesById = new Map()

  for (const exploitation of point.declarants ?? []) {
    if (declarantUserIdsSet && !declarantUserIdsSet.has(exploitation.declarantUserId)) {
      continue
    }

    for (const usage of getExploitationWaterUses(exploitation)) {
      const rootUsage = getRootUsage(usage)

      if (!rootUsage?.id || rootUsage.dashboardVisible === false) {
        continue
      }

      usagesById.set(rootUsage.id, serializeWaterUse(rootUsage))
    }
  }

  return [...usagesById.values()]
}

function serializeZoneRight(right) {
  const permissions = sortZonePermissions(
    (right.permissions || []).map(item => item.permission || item)
  )

  return {
    id: right.zone.id,
    type: right.zone.type,
    code: right.zone.code,
    name: right.zone.name,
    isDashboardDefault: right.isDashboardDefault === true,
    isAdmin: permissions.length === ZONE_PERMISSION_CODES.length,
    permissions,
    startDate: right.startDate,
    endDate: right.endDate
  }
}

function getDashboardScope(user) {
  if (user.role !== 'DECLARANT') {
    return 'TERRITORY'
  }

  return user.declarant?.declarantRole === 'COLLECTEUR'
    ? 'COLLECTOR'
    : 'DECLARANT'
}

function getDeclarantPointWhere(declarantUserIds, collecteurUserId = null) {
  if (collecteurUserId) {
    return {
      declarants: {
        some: getExploitationDeclarantWhere(declarantUserIds, collecteurUserId)
      }
    }
  }

  if (!declarantUserIds) {
    return {}
  }

  return {
    declarants: {
      some: {
        declarantUserId: {
          in: declarantUserIds
        }
      }
    }
  }
}

function getExploitationDeclarantWhere(declarantUserIds, collecteurUserId = null) {
  if (collecteurUserId) {
    return {
      collecteurs: {
        some: {collecteurUserId}
      },
      declarant: {
        declarantRole: 'PRELEVEUR',
        user: {
          deletedAt: null
        }
      }
    }
  }

  if (!declarantUserIds) {
    return {
      declarant: {
        declarantRole: 'PRELEVEUR',
        user: {
          deletedAt: null
        }
      }
    }
  }

  return {
    declarantUserId: {
      in: declarantUserIds
    },
    declarant: {
      user: {
        deletedAt: null
      }
    }
  }
}

export function getCompletedDashboardSourceWhere() {
  return {
    type: {
      in: [...DASHBOARD_SOURCE_TYPES]
    },
    status: DASHBOARD_SOURCE_STATUS
  }
}

async function getAccessibleZoneRights(user, {declarantUserIds, collecteurUserId, client}) {
  if (user.role === 'ADMIN') {
    const zones = await client.zone.findMany({
      where: {
        pointPrelevementZones: {
          some: {
            pointPrelevement: {
              deletedAt: null
            }
          }
        }
      },
      select: {
        id: true,
        type: true,
        code: true,
        name: true
      },
      orderBy: {
        name: 'asc'
      }
    })

    return zones.map(zone => ({
      zone,
      isAdmin: true,
      permissions: ZONE_PERMISSION_CODES,
      startDate: null,
      endDate: null
    }))
  }

  if (user.role === 'DECLARANT') {
    const zones = await client.zone.findMany({
      where: {
        type: {in: ['SAGE', 'PTGE']},
        pointPrelevementZones: {
          some: {
            pointPrelevement: {
              deletedAt: null,
              ...getDeclarantPointWhere(declarantUserIds, collecteurUserId)
            }
          }
        }
      },
      select: {
        id: true,
        type: true,
        code: true,
        name: true
      },
      orderBy: {
        name: 'asc'
      }
    })

    return zones.map(zone => ({
      zone,
      isAdmin: false,
      permissions: [],
      startDate: null,
      endDate: null
    }))
  }

  return client.instructorZone.findMany({
    where: activeInstructorZoneWhere(user.id, {permission: 'zone.dashboard.read'}),
    include: {
      permissions: true,
      zone: {
        select: {
          id: true,
          type: true,
          code: true,
          name: true
        }
      }
    },
    orderBy: {
      createdAt: 'asc'
    }
  })
}

function selectDashboardZones(user, zones, codes, zoneId) {
  if (zoneId !== undefined) {
    if (resourceIdSchema.required().validate(zoneId).error) {
      throw createHttpError(400, 'L’identifiant de zone est invalide.')
    }
    const zone = zones.find(item => item.id === zoneId.toLowerCase())
    if (!zone) throw createHttpError(403, 'Cette zone ne vous est pas accessible.')
    return [zone]
  }
  if (user.role === 'ADMIN') {
    return codes.length ? zones.filter(zone => codes.includes(zone.code)) : zones
  }
  // Older clients can still request one code. A code shared by two types is ambiguous.
  if (codes.length === 1) {
    const matches = zones.filter(zone => zone.code === codes[0])
    if (matches.length === 1) return matches
  }
  const initial = zones.find(zone => zone.isDashboardDefault) ?? zones[0]
  return initial ? [initial] : []
}

export async function resolveDashboardZoneSelection(user, requestedZoneCodesValue, {
  requestedZoneId, pointScope = getDashboardMapPointScope(user), getZoneRights = getAccessibleZoneRights, client = prisma
} = {}) {
  const rights = await getZoneRights(user, {...pointScope, client})
  const accessibleZones = rights.map(serializeZoneRight).sort((a, b) =>
    a.name.localeCompare(b.name, 'fr') || a.type.localeCompare(b.type) || a.code.localeCompare(b.code))
  const requestedZoneCodes = splitZoneCodes(requestedZoneCodesValue)
  const selectedZones = selectDashboardZones(user, accessibleZones, requestedZoneCodes, requestedZoneId)
  return {accessibleZones, requestedZoneCodes, selectedZones}
}

export function dashboardSelectionFields({accessibleZones, requestedZoneCodes, selectedZones}) {
  return {
    selectedZoneId: selectedZones.length === 1 ? selectedZones[0].id : null,
    selectedZoneCodes: selectedZones.map(zone => zone.code),
    unknownZoneCodes: requestedZoneCodes.filter(code => !accessibleZones.some(zone => zone.code === code))
  }
}

function getDashboardPointWhere(zoneIds, declarantUserIds, collecteurUserId = null) {
  return {
    deletedAt: null,
    ...getDeclarantPointWhere(declarantUserIds, collecteurUserId),
    ...(zoneIds.length > 0
      ? {
        zones: {
          some: {
            zoneId: {
              in: zoneIds
            }
          }
        }
      }
      : {})
  }
}

async function loadDashboardPointCorpus(
  zoneIds,
  {
    client = prisma, collecteurUserId = null,
    declarantUserIds = null,
    getCoordinatesByPointIds = getCoordsByPointIds,
    requireZoneFilter = true
  } = {}
) {
  if (requireZoneFilter && zoneIds.length === 0) {
    return {coordinatesById: new Map(), points: []}
  }

  const points = await client.pointPrelevement.findMany({
    where: getDashboardPointWhere(zoneIds, declarantUserIds, collecteurUserId),
    select: {
      id: true,
      name: true,
      usageName: true,
      flowType: true,
      nature: true,
      withdrawalType: true,
      declarants: {
        where: getExploitationDeclarantWhere(declarantUserIds, collecteurUserId),
        select: {
          declarantUserId: true,
          usage: {
            include: {
              parent: true
            }
          },
          secondaryUsageLinks: {
            select: {
              usage: {
                include: {parent: true}
              }
            },
            orderBy: {usageId: 'asc'}
          }
        }
      }
    },
    orderBy: {
      name: 'asc'
    }
  })
  const coordinatesById = await getCoordinatesByPointIds(points.map(point => point.id))

  return {coordinatesById, points}
}

function serializeDashboardPointCorpus({coordinatesById, points}, declarantUserIds) {
  return points.map(point => ({
    id: point.id,
    name: point.name,
    usageName: point.usageName,
    flowType: point.flowType,
    nature: point.nature,
    withdrawalType: point.withdrawalType,
    coordinates: coordinatesById.get(point.id) ?? null,
    usages: getPointDashboardUsages(point, declarantUserIds)
  }))
}

export async function listDashboardPoints(zoneIds, options = {}) {
  const corpus = await loadDashboardPointCorpus(zoneIds, options)

  return serializeDashboardPointCorpus(corpus, options.declarantUserIds ?? null)
}

export async function countDashboardPoints(
  zoneIds,
  {client = prisma, declarantUserIds = null, collecteurUserId = null, requireZoneFilter = true} = {}
) {
  if (requireZoneFilter && zoneIds.length === 0) {
    return 0
  }

  return client.pointPrelevement.count({
    where: getDashboardPointWhere(zoneIds, declarantUserIds, collecteurUserId)
  })
}

function buildUsageDistributionFromExploitations(exploitations) {
  const pointIdsByUsageId = new Map()
  const serializedUsagesById = new Map()

  for (const exploitation of exploitations) {
    for (const usage of getExploitationWaterUses(exploitation)) {
      addPointToUsage(pointIdsByUsageId, serializedUsagesById, usage, exploitation.pointPrelevementId)
    }
  }

  return [...pointIdsByUsageId.entries()]
    .map(([usageId, pointIds]) => ({
      usage: serializedUsagesById.get(usageId),
      count: pointIds.size
    }))
    .sort(compareUsageCodes)
}

export function buildUsageDistributionFromDashboardPoints(points) {
  return buildUsageDistributionFromExploitations(
    points.flatMap(point => (point.declarants ?? []).map(exploitation => ({
      ...exploitation,
      pointPrelevementId: point.id
    })))
  )
}

export async function loadDashboardUsageExploitations(
  zoneIds,
  {client = prisma, declarantUserIds = null, collecteurUserId = null, flowType} = {}
) {
  if (zoneIds.length === 0) {
    return []
  }

  const exploitations = await client.declarantPointPrelevement.findMany({
    where: {
      ...getExploitationDeclarantWhere(declarantUserIds, collecteurUserId),
      pointPrelevement: {
        deletedAt: null,
        ...(flowType && {flowType}),
        zones: {
          some: {
            zoneId: {
              in: zoneIds
            }
          }
        }
      }
    },
    select: {
      pointPrelevementId: true,
      usageId: true,
      secondaryUsageLinks: {orderBy: {usageId: 'asc'}}
    }
  })
  // The same SANDRE definition can be shared by thousands of exploitations.
  // Load each referenced definition once, including its parent category.
  const usageIds = new Set()
  for (const row of exploitations) {
    usageIds.add(row.usageId)
    for (const link of row.secondaryUsageLinks) usageIds.add(link.usageId)
  }

  if (!usageIds.size) return []
  const usages = await client.sandreWaterUse.findMany({where: {id: {in: [...usageIds]}}, include: {parent: true}})
  const usagesById = new Map(usages.map(usage => [usage.id, usage]))
  return exploitations.map(row => ({
    pointPrelevementId: row.pointPrelevementId,
    usage: usagesById.get(row.usageId),
    secondaryUsageLinks: row.secondaryUsageLinks.map(link => ({...link, usage: usagesById.get(link.usageId)}))
  }))
}

export async function getUsageDistribution(zoneIds, {
  client = prisma,
  declarantUserIds = null,
  collecteurUserId = null,
  loadExploitations = loadDashboardUsageExploitations
} = {}) {
  return buildUsageDistributionFromExploitations(
    await loadExploitations(zoneIds, {client, declarantUserIds, collecteurUserId})
  )
}

export async function getDashboardTerritoryPointData({
  declarantUserIds,
  collecteurUserId,
  includePoints,
  shouldLoadActivityPoints,
  zoneIds
}, {
  countPoints = countDashboardPoints,
  getDistribution = getUsageDistribution,
  listPoints = listDashboardPoints,
  loadPointCorpus = loadDashboardPointCorpus
} = {}) {
  const pointScope = collecteurUserId ? {collecteurUserId, declarantUserIds} : {declarantUserIds}
  if (!includePoints) {
    const [totalPoints, usageDistribution] = await Promise.all([
      countPoints(zoneIds, pointScope),
      getDistribution(zoneIds, pointScope)
    ])

    return {
      activityPoints: shouldLoadActivityPoints ? [] : null,
      points: [],
      totalPoints,
      usageDistribution
    }
  }

  const [pointCorpus, activityPoints] = await Promise.all([
    loadPointCorpus(zoneIds, pointScope),
    shouldLoadActivityPoints
      ? listPoints([], {...pointScope, requireZoneFilter: false})
      : Promise.resolve(null)
  ])
  const points = serializeDashboardPointCorpus(pointCorpus, declarantUserIds)

  return {
    activityPoints,
    points,
    totalPoints: points.length,
    usageDistribution: buildUsageDistributionFromDashboardPoints(pointCorpus.points)
  }
}

// Build the eligible set once inside PostgreSQL instead of passing all chunk
// identifiers to Node and back for every selected week or month.
function declarationScopeSql(zoneIds, declarantUserIds, nativeMarker) {
  const actorScope = declarantUserIds === null
    ? Prisma.empty
    : declarantUserIds.length === 0
      ? Prisma.sql`AND false`
      : Prisma.sql`AND (
        EXISTS (SELECT 1 FROM "Declaration" d WHERE d.id = s."declarationId"
          AND (d."declarantUserId" IN (${getZoneIdsSql(declarantUserIds)})
            OR d."createdByDeclarantUserId" IN (${getZoneIdsSql(declarantUserIds)})))
        OR (s.type = 'API' AND (
          c."preleveurUserId" IN (${getZoneIdsSql(declarantUserIds)})
          OR c."submittedByDeclarantUserId" IN (${getZoneIdsSql(declarantUserIds)})
          OR c."collecteurUserId" IN (${getZoneIdsSql(declarantUserIds)})
        ))
      )`
  return Prisma.sql`points AS MATERIALIZED (
    SELECT p.id FROM "PointPrelevement" p WHERE p."deletedAt" IS NULL AND p."flowType" = 'PRELEVEMENT'
      AND EXISTS (SELECT 1 FROM "PointPrelevementZone" ppz WHERE ppz."pointPrelevementId" = p.id
        AND ppz."zoneId" IN (${getZoneIdsSql(zoneIds)}))
  ), sources AS MATERIALIZED (
    SELECT s.id, s.type, s."declarationId" FROM "Source" s WHERE true ${COMPLETED_DASHBOARD_SOURCE_SQL}
  ), scoped_chunks AS MATERIALIZED (
    SELECT c.id, c."pointPrelevementId", c."usageId", c."minDate", c."maxDate", c."calculationStrategy",
      ${nativeMarker} AS native
    FROM points p JOIN "Chunk" c ON c."pointPrelevementId" = p.id JOIN sources s ON s.id = c."sourceId"
    JOIN "SandreWaterUse" usage ON usage.id = c."usageId"
    LEFT JOIN "SandreWaterUse" parent_usage ON parent_usage.id = usage."parentId"
    WHERE c."instructionStatus" <> 'REJECTED' AND (c."flowType" IS NULL OR c."flowType" = 'PRELEVEMENT') ${actorScope}
      AND (CASE WHEN usage.kind = 'SUB_USAGE' AND parent_usage.id IS NOT NULL
        THEN parent_usage."dashboardVisible" ELSE usage."dashboardVisible" END) IS DISTINCT FROM false
  )`
}

// A valid summary contains only observation facts. Membership, the actor,
// publication, instruction and use visibility still come from scoped_chunks.
const NATIVE_SERIES_SQL = Prisma.sql`native_series AS MATERIALIZED (
  SELECT c.id, c."pointPrelevementId", c."usageId", summary.groups
  FROM scoped_chunks c LEFT JOIN "ChunkValueSummary" summary ON summary."chunkId" = c.id
    AND summary.valid AND summary."formatVersion" = ${CHUNK_VALUE_SUMMARY_VERSION}
  WHERE c.native
)`

async function readDeclarationAggregate(client, query) {
  // The per-series lookups inflate PostgreSQL's cost estimate. For these two
  // queries, compiling the plan costs more than executing it on a territory.
  // A batch transaction returns the connection with its original JIT setting.
  // A caller-owned transaction already supplies its own execution settings.
  if (client !== prisma) return client.$queryRaw(query)
  const [, rows] = await client.$transaction([
    client.$executeRaw`SET LOCAL jit = off`,
    client.$queryRaw(query)
  ])
  return rows
}

export async function getDeclarationPeriodOptions(
  zoneIds,
  periodType,
  {client = prisma, declarantUserIds = null, now = new Date()} = {}
) {
  const currentPeriodKey = getDeclarationPeriodKey(periodType, now)

  if (zoneIds.length === 0 || declarantUserIds?.length === 0) {
    return [serializeDeclarationPeriodOption(periodType, currentPeriodKey)]
  }

  const unit = periodType === 'week' ? 'week' : 'month'
  const interval = periodType === 'week' ? '1 week' : '1 month'
  const format = periodType === 'week' ? 'IYYY-"W"IW' : 'YYYY-MM'
  // Keep one range per chunk: a global min/max would fill gaps between sources.
  // METER keeps its historical per-chunk bounds, with an exclusive end in Paris.
  const rows = await readDeclarationAggregate(client, Prisma.sql`
    WITH ${declarationScopeSql(zoneIds, declarantUserIds, NATIVE_INTERVAL_SQL)}, ${NATIVE_SERIES_SQL}, native_bounds AS (
      SELECT c.id, MIN(g."minPeriodStart") AS start, MAX(GREATEST(g."maxPeriodStart", g."maxCoveredPeriodEnd")) AS "end"
      FROM native_series c CROSS JOIN LATERAL jsonb_to_recordset(c.groups) AS g(
        "minPeriodStart" timestamp, "maxPeriodStart" timestamp, "maxCoveredPeriodEnd" timestamp)
      WHERE c.groups IS NOT NULL GROUP BY c.id
      UNION ALL
      SELECT c.id, MIN(v."periodStart"), MAX(GREATEST(v."periodStart", v."periodEnd" - INTERVAL '1 millisecond'))
      FROM native_series c JOIN "ChunkValue" v ON v."chunkId" = c.id WHERE c.groups IS NULL GROUP BY c.id
    ), meter_bounds AS (
      SELECT v."chunkId", MIN(v."periodStart") AS start, MAX(v."periodEnd") AS "end"
      FROM scoped_chunks c JOIN "ChunkValue" v ON v."chunkId" = c.id
      WHERE c."calculationStrategy" = 'METER' AND v.frequency = 'irregular' AND v."periodEnd" > v."periodStart"
      GROUP BY v."chunkId"
    ), ranges AS (
      SELECT c."minDate"::timestamp AS start, c."maxDate"::timestamp AS "end" FROM scoped_chunks c
      WHERE c."calculationStrategy" <> 'METER' AND c.native IS NOT TRUE
      UNION ALL
      SELECT start AT TIME ZONE 'UTC' AT TIME ZONE 'Indian/Reunion', "end" AT TIME ZONE 'UTC' AT TIME ZONE 'Indian/Reunion'
      FROM native_bounds
      UNION ALL
      SELECT start AT TIME ZONE 'UTC' AT TIME ZONE 'Europe/Paris',
        ("end" - INTERVAL '1 millisecond') AT TIME ZONE 'UTC' AT TIME ZONE 'Europe/Paris' FROM meter_bounds
    ), period_ranges AS (
      SELECT DISTINCT date_trunc(${unit}, ranges.start) AS start,
        LEAST(date_trunc(${unit}, ranges."end"), ${getDeclarationPeriodStart(periodType, currentPeriodKey)}::timestamp) AS "end"
      FROM ranges
    )
    SELECT DISTINCT to_char(period.start, ${format}) AS key
    FROM period_ranges
    CROSS JOIN LATERAL generate_series(period_ranges.start, period_ranges."end", ${interval}::interval) period(start)
  `)
  const periodKeys = new Set([currentPeriodKey, ...rows.map(row => row.key)])

  return [...periodKeys]
    .sort()
    .reverse()
    .map(periodKey => serializeDeclarationPeriodOption(periodType, periodKey))
}

export function buildRegisteredChunkPresenceQuery({zoneIds, declarantUserIds = null, periodStart, nextPeriodStart}) {
  const nativeStart = nativeBusinessDateBoundary(periodStart)
  const nativeEnd = nativeBusinessDateBoundary(nextPeriodStart)
  const meterStart = parisPeriodStart(periodStart)
  const meterEnd = parisPeriodStart(nextPeriodStart)
  // Presence historically recognizes the JSON boolean. The calendar inventory
  // also recognizes older sources that stored the marker as the string "true".
  const nativeMarker = Prisma.sql`c.metadata->'nativeTemporal' = 'true'::jsonb`
  return Prisma.sql`
    WITH ${declarationScopeSql(zoneIds, declarantUserIds, nativeMarker)}, ${NATIVE_SERIES_SQL}
    SELECT c."pointPrelevementId", c."usageId" FROM scoped_chunks c
    WHERE c."calculationStrategy" <> 'METER' AND c.native IS NOT TRUE
      AND c."minDate" < ${nextPeriodStart} AND c."maxDate" >= ${periodStart}
    UNION
    SELECT c."pointPrelevementId", c."usageId" FROM native_series c CROSS JOIN LATERAL (
      SELECT 1 FROM "ChunkValue" v WHERE v."chunkId" = c.id AND v."periodStart" < ${nativeEnd}
        AND (v."periodEnd" > ${nativeStart} OR v."periodStart" >= ${nativeStart}) LIMIT 1
    ) present
    WHERE (c.groups IS NULL OR EXISTS (
      SELECT 1 FROM jsonb_to_recordset(c.groups) g("minPeriodStart" timestamp, "maxPeriodStart" timestamp, "maxPeriodEnd" timestamp)
      WHERE g."minPeriodStart" < ${nativeEnd} AND (g."maxPeriodEnd" > ${nativeStart} OR g."maxPeriodStart" >= ${nativeStart})))
    UNION
    SELECT c."pointPrelevementId", c."usageId" FROM scoped_chunks c JOIN "ChunkValue" v ON v."chunkId" = c.id
    WHERE c."calculationStrategy" = 'METER' AND v.frequency = 'irregular' AND v."metricTypeCode" IN (${Prisma.join(VOLUME_METRIC_TYPE_CODES)})
      AND v."periodStart" < ${meterEnd} AND v."periodEnd" > ${meterStart}
  `
}

export async function getRegisteredPoints(
  zoneIds,
  periodType,
  periodKey,
  {client = prisma, declarantUserIds = null, loadExploitations = loadDashboardUsageExploitations} = {}
) {
  if (zoneIds.length === 0 || declarantUserIds?.length === 0) {
    return {byUsage: [], pointIds: [], missingPointIds: []}
  }

  const pointIdsByUsageId = new Map()
  const usagesById = new Map()

  const periodStart = getDeclarationPeriodStart(periodType, periodKey)
  const nextPeriodStart = getNextDeclarationPeriodStart(periodType, periodKey)
  const [exploitations, declaredPoints] = await Promise.all([
    loadExploitations(zoneIds, {client, declarantUserIds, flowType: 'PRELEVEMENT'}),
    readDeclarationAggregate(client, buildRegisteredChunkPresenceQuery({zoneIds, declarantUserIds, periodStart, nextPeriodStart}))
  ])

  for (const exploitation of exploitations) {
    for (const usage of getExploitationWaterUses(exploitation)) {
      addPointToUsage(
        pointIdsByUsageId,
        usagesById,
        usage,
        exploitation.pointPrelevementId
      )
    }
  }

  const declaredPointIdsByUsageId = new Map()
  const declaredUsages = declaredPoints.length > 0
    ? await client.sandreWaterUse.findMany({
      where: {id: {in: [...new Set(declaredPoints.map(point => point.usageId))]}}, include: {parent: true}
    })
    : []
  const declaredUsagesById = new Map(declaredUsages.map(usage => [usage.id, usage]))

  for (const point of declaredPoints) {
    const usageId = addPointToUsage(
      pointIdsByUsageId,
      usagesById,
      declaredUsagesById.get(point.usageId),
      point.pointPrelevementId
    )

    if (!usageId) {
      continue
    }

    if (!declaredPointIdsByUsageId.has(usageId)) {
      declaredPointIdsByUsageId.set(usageId, new Set())
    }

    declaredPointIdsByUsageId.get(usageId).add(point.pointPrelevementId)
  }

  const byUsage = [...pointIdsByUsageId.entries()]
    .map(([usageId, pointIds]) => {
      const declaredPointIds = declaredPointIdsByUsageId.get(usageId) ?? new Set()
      const declaredPointsCount = declaredPointIds.size
      const totalPointsCount = pointIds.size

      return {
        usage: usagesById.get(usageId),
        declaredPointsCount,
        missingPointsCount: Math.max(totalPointsCount - declaredPointsCount, 0),
        totalPointsCount
      }
    })
    .filter(item => item.usage && item.totalPointsCount > 0)
    .sort(compareUsageCodes)

  const pointIds = [...new Set([...pointIdsByUsageId.values()].flatMap(ids => [...ids]))]
  const declaredIds = new Set([...declaredPointIdsByUsageId.values()].flatMap(ids => [...ids]))
  return {byUsage, pointIds, missingPointIds: pointIds.filter(id => !declaredIds.has(id))}
}

export async function getRegisteredPrelevementsByUsage(zoneIds, periodType, periodKey, options) {
  return (await getRegisteredPoints(zoneIds, periodType, periodKey, options)).byUsage
}

async function canListRegisteredPoints(user, zones, pointIds, client = prisma) {
  if (!zones.length || !pointIds.length) return false
  if (user.role === 'ADMIN' || (user.role === 'INSTRUCTOR' && zones.every(zone => zone.permissions.includes('pp.list')))) return true
  const allowed = user.role === 'DECLARANT' && user.id ? declarantPointAccessWhere(user.id)
    : user.role === 'INSTRUCTOR' && user.id ? {zones: {some: {zone: {instructorZones: {some: activeInstructorZoneWhere(user.id, {permission: 'pp.list'})}}}}}
      : null
  if (!allowed) return false
  // Check all counted points, including those declared under another usage.
  // Limit each IN clause to avoid PostgreSQL's bind-parameter limit.
  for (let offset = 0; offset < pointIds.length; offset += 5000) {
    const ids = pointIds.slice(offset, offset + 5000)
    // eslint-disable-next-line no-await-in-loop -- Stop as soon as a point is inaccessible.
    const count = await client.pointPrelevement.count({where: {id: {in: ids}, deletedAt: null, ...allowed}})
    if (count !== ids.length) return false
  }
  return true
}

export async function buildDashboardMissingPoints(user, query, client) {
  const {periodType, period} = query
  const filters = parseMissingPointFilters(query)
  if (!['week', 'month'].includes(periodType) || typeof period !== 'string' || !parseDeclarationPeriodKey(period, periodType)) {
    throw createHttpError(400, 'Période invalide.')
  }
  const selection = await resolveDashboardZoneSelection(user, query.zones, {requestedZoneId: query.zoneId, client})
  const zoneIds = selection.selectedZones.map(zone => zone.id)
  if (!zoneIds.length || dashboardSelectionFields(selection).unknownZoneCodes.length) {
    throw createHttpError(403, 'Ce territoire ne vous est pas accessible.')
  }
  const {pointIds, missingPointIds} = await getRegisteredPoints(zoneIds, periodType, period, {client})
  if (!await canListRegisteredPoints(user, selection.selectedZones, pointIds, client)) {
    throw createHttpError(403, 'Vous ne pouvez pas consulter la liste complète de ces points.')
  }
  const result = await readMissingPointPage(client, user, selection.accessibleZones, missingPointIds, filters)
  return {...result, unfilteredTotal: missingPointIds.length, pageSize: filters.pageSize,
    zones: selection.selectedZones.map(({id, name, type}) => ({id, name, type})),
    periodLabel: serializeDeclarationPeriodOption(periodType, period).label}
}

export async function getDashboardMissingPointsHandler(req, res) {
  const data = await prisma.$transaction(async client => {
    await client.$executeRaw`SET LOCAL jit = off`
    return buildDashboardMissingPoints(req.user, req.query, client)
  }, {isolationLevel: 'RepeatableRead', timeout: 30000})
  res.json(data)
}

export async function buildDashboardOriginComparison(user, query, {
  resolveSelection = resolveDashboardZoneSelection, getVolumes = getOriginDashboardVolumes, readStatistics
} = {}) {
  if (!query.zoneId) throw createHttpError(400, 'Sélectionnez un territoire.')
  const {selectedZones} = await resolveSelection(user, undefined, {requestedZoneId: query.zoneId})
  const [zone] = selectedZones
  if (!zone || !['SAGE', 'PTGE', 'DEPARTEMENT'].includes(zone.type)) throw createHttpError(403, 'Territoire indisponible pour ces courbes.')
  const {year, flowType = 'PRELEVEMENT'} = query
  const read = getTerritorialStatisticsReader([zone.id], null, readStatistics)
  const {originOptions, byOrigin, selectedYear} = await getVolumes([zone.id], {origin: 'auto', year, flowType}, {
    readObservations: load => read(['observations', flowType, typeof year, year], load)
  })
  // A territory without measurements in the requested year must not show a different year's curve.
  const matchesYear = !year || Number(year) === selectedYear
  return {zoneId: zone.id, selectedYear: matchesYear ? selectedYear : null, originOptions, byOrigin: matchesYear ? byOrigin : []}
}

export async function getDashboardOriginComparisonHandler(req, res) {
  res.json(await buildDashboardOriginComparison(req.user, req.query, {readStatistics: startDashboardStatisticsRequest()}))
}

export async function getVolumeYearOptions(zoneIds, waterBodyTypes, {client = prisma} = {}) {
  const currentYear = new Date().getUTCFullYear()

  if (zoneIds.length === 0) {
    return [currentYear]
  }

  const rows = await client.$queryRaw(Prisma.sql`
    WITH available_ranges AS (
    SELECT DISTINCT
      EXTRACT(YEAR FROM CASE WHEN ${EXACT_METER_INTERVAL_SQL}
        THEN v."periodStart" AT TIME ZONE 'UTC' AT TIME ZONE 'Europe/Paris'
        WHEN ${NATIVE_INTERVAL_SQL} THEN ${NATIVE_START_SQL} ELSE v."periodStart" END)::int AS first_year,
      EXTRACT(YEAR FROM CASE WHEN ${EXACT_METER_INTERVAL_SQL}
        THEN GREATEST(v."periodStart", v."periodEnd" - INTERVAL '1 microsecond') AT TIME ZONE 'UTC' AT TIME ZONE 'Europe/Paris'
        WHEN ${NATIVE_INTERVAL_SQL} THEN ${NATIVE_END_SQL}
        ELSE v."periodStart" END)::int AS last_year
    FROM "ChunkValue" v
    JOIN "Chunk" c ON c.id = v."chunkId"
    JOIN "Source" s ON s.id = c."sourceId"
    JOIN "PointPrelevement" p ON p.id = c."pointPrelevementId"
    JOIN "SandreWaterUse" usage ON usage.id = c."usageId"
    LEFT JOIN "SandreWaterUse" parent_usage ON parent_usage.id = usage."parentId"
    WHERE v."metricTypeCode" IN (${Prisma.join(VOLUME_METRIC_TYPE_CODES)})
      AND v.value <> 0
      AND (NOT ${EXACT_METER_INTERVAL_SQL} OR v."periodEnd" > v."periodStart")
      AND c."pointPrelevementId" IS NOT NULL
      AND c."instructionStatus" <> 'REJECTED'
      ${COMPLETED_DASHBOARD_SOURCE_SQL}
      AND p."deletedAt" IS NULL
      AND EXISTS (
        SELECT 1
        FROM "PointPrelevementZone" ppz
        WHERE ppz."pointPrelevementId" = p.id
          AND ppz."zoneId" IN (${getZoneIdsSql(zoneIds)})
      )
      ${getWaterBodyTypesSql(waterBodyTypes)}
      ${getVisibleUsageSql()}
    )
    SELECT DISTINCT available_year.year
    FROM available_ranges
    CROSS JOIN LATERAL generate_series(first_year, LEAST(last_year, ${currentYear})) available_year(year)
    ORDER BY year DESC
  `)

  const yearOptions = [
    ...new Set([
      currentYear,
      ...rows.map(row => Number(row.year)).filter(Number.isInteger)
    ])
  ].filter(year => year <= currentYear)

  return yearOptions.sort((a, b) => b - a)
}

function buildEmptyVolumeChart(metric, selectedYear) {
  return {
    key: metric.key,
    metricTypeCode: metric.metricTypeCode,
    flowType: metric.flowType,
    title: metric.title,
    unit: 'm³',
    usages: [],
    months: Array.from({length: 12}, (_item, index) =>
      serializeVolumeMonth(selectedYear, index + 1))
  }
}

function addMonthlyVolume(chart, month, usage, volume) {
  if (month) {
    month.usages.push({usage, volume})
    month.total += volume
  } else {
    chart.volumesWithoutMonthlyDetail = (chart.volumesWithoutMonthlyDetail ?? 0) + volume
  }
}

function finishVolumeChart(chart, usageTotals, usagesById, reportedUsages, byOrigin) {
  if (byOrigin) chart.title = chart.title.replace('par usage', 'par sous-usage')
  chart.usages = [...usageTotals.entries()]
    .map(([usageId, total]) => ({
      usage: usagesById.get(usageId),
      total,
      hasData: byOrigin ? reportedUsages.has(usageId) : total > 0
    }))
    .filter(item => item.usage)
    .sort(compareUsageCodes)

  for (const month of chart.months) {
    month.usages = month.usages
      .map(item => ({
        ...item,
        percentage: month.total > 0 ? item.volume / month.total * 100 : 0
      }))
      .sort(compareUsageCodes)
  }
}

export function buildVolumeCharts(rows, selectedYear, expectedUsages = [], {byOrigin = false} = {}) {
  const chartsByFlowType = new Map(
    VOLUME_CHART_METRICS.map(metric => [
      metric.flowType,
      buildEmptyVolumeChart(metric, selectedYear)
    ])
  )
  const usageTotalsByFlowType = new Map(
    VOLUME_CHART_METRICS.map(metric => [metric.flowType, new Map()])
  )
  const usagesByFlowTypeAndId = new Map(
    VOLUME_CHART_METRICS.map(metric => [metric.flowType, new Map()])
  )

  const reportedUsageIds = new Map(VOLUME_CHART_METRICS.map(metric => [metric.flowType, new Set()]))
  for (const item of expectedUsages) {
    const usageTotals = usageTotalsByFlowType.get(item.flowType)
    const usagesById = usagesByFlowTypeAndId.get(item.flowType)
    const {usage} = item

    if (!usageTotals || !usage?.id) {
      continue
    }

    usagesById.set(usage.id, usage)
    usageTotals.set(usage.id, usageTotals.get(usage.id) ?? 0)
  }

  for (const row of rows) {
    const chart = chartsByFlowType.get(row.flowType)
    const usageTotals = usageTotalsByFlowType.get(row.flowType)
    const usagesById = usagesByFlowTypeAndId.get(row.flowType)

    if (!chart) {
      continue
    }

    const month = chart.months[Number(row.month) - 1]
    const usage = serializeUsageFromVolumeRow(row)
    const volume = Number(row.volume) || 0

    if (!month && row.month !== null) {
      continue
    }

    usagesById.set(usage.id, usage)
    usageTotals.set(usage.id, (usageTotals.get(usage.id) ?? 0) + volume)

    reportedUsageIds.get(row.flowType).add(usage.id)
    if (volume !== 0 || byOrigin) addMonthlyVolume(chart, month, usage, volume)
  }

  for (const metric of VOLUME_CHART_METRICS) {
    const chart = chartsByFlowType.get(metric.flowType)
    const usageTotals = usageTotalsByFlowType.get(metric.flowType)
    const usagesById = usagesByFlowTypeAndId.get(metric.flowType)

    finishVolumeChart(chart, usageTotals, usagesById, reportedUsageIds.get(metric.flowType), byOrigin)
  }

  return Object.fromEntries(
    VOLUME_CHART_METRICS.map(metric => [metric.key, chartsByFlowType.get(metric.flowType)])
  )
}

async function getExpectedVolumeUsages(
  zoneIds,
  selectedYear,
  selectedWaterBodyTypes,
  {client = prisma, origin, flowType} = {}
) {
  if (zoneIds.length === 0) {
    return []
  }

  const yearStart = new Date(Date.UTC(selectedYear, 0, 1))
  const nextYearStart = new Date(Date.UTC(selectedYear + 1, 0, 1))
  const exploitations = await client.declarantPointPrelevement.findMany({
    where: {
      status: {
        not: 'ABANDONNEE'
      },
      ...getExploitationDeclarantWhere(null),
      AND: [
        {
          OR: [
            {startDate: null},
            {startDate: {lt: nextYearStart}}
          ]
        },
        {
          OR: [
            {endDate: null},
            {endDate: {gte: yearStart}}
          ]
        }
      ],
      pointPrelevement: {
        deletedAt: null,
        ...(origin && {nature: origin === UNKNOWN_POINT_ORIGIN ? null : origin}),
        ...(flowType && {flowType}),
        zones: {
          some: {
            zoneId: {
              in: zoneIds
            }
          }
        },
        ...(selectedWaterBodyTypes === null
          ? {}
          : {
            waterBodyType: {
              in: selectedWaterBodyTypes
            }
          })
      }
    },
    select: {
      pointPrelevement: {
        select: {
          flowType: true
        }
      },
      usage: {
        include: {
          parent: true
        }
      }
    }
  })

  const usagesByFlowTypeAndId = new Map()

  for (const exploitation of exploitations) {
    const {flowType} = exploitation.pointPrelevement
    const usage = origin ? exploitation.usage : getRootUsage(exploitation.usage)

    if (!usage?.id || usage.dashboardVisible === false || (origin && (usage.parent?.dashboardVisible === false
      || ['0', '1', '17'].includes(usage.code) || ['0', '1', '17'].includes(usage.parent?.code)))) {
      continue
    }

    usagesByFlowTypeAndId.set(`${flowType}:${usage.id}`, {
      flowType,
      usage: serializeWaterUse(usage)
    })
  }

  return [...usagesByFlowTypeAndId.values()]
}

export async function getVolumesByUsage(
  zoneIds,
  selectedYear,
  selectedWaterBodyTypes,
  {client = prisma} = {}
) {
  if (zoneIds.length === 0) {
    return buildVolumeCharts([], selectedYear)
  }

  const [rows, expectedUsages] = await Promise.all([
    client.$queryRaw(Prisma.sql`
      SELECT
        ${VOLUME_FLOW_TYPE_SQL} AS "flowType",
        volume_period.month,
        COALESCE(parent_usage.id, usage.id) AS "usageId",
        COALESCE(parent_usage.code, usage.code) AS "usageCode",
        COALESCE(parent_usage.mnemonic, usage.mnemonic) AS "usageMnemonic",
        COALESCE(parent_usage.label, usage.label) AS "usageLabel",
        COALESCE(parent_usage.color, usage.color) AS "usageColor",
        SUM(volume_period.volume)::float8 AS volume
      FROM "ChunkValue" v
      JOIN "Chunk" c ON c.id = v."chunkId"
      JOIN "Source" s ON s.id = c."sourceId"
      JOIN "PointPrelevement" p ON p.id = c."pointPrelevementId"
      JOIN "SandreWaterUse" usage ON usage.id = c."usageId"
      LEFT JOIN "SandreWaterUse" parent_usage ON parent_usage.id = usage."parentId"
      ${buildDashboardVolumeMonthProjection(selectedYear)}
      WHERE v."metricTypeCode" IN (${Prisma.join(VOLUME_METRIC_TYPE_CODES)})
        AND (
          (NOT ${EXACT_METER_INTERVAL_SQL}
            AND NOT COALESCE(${NATIVE_INTERVAL_SQL}, false)
            AND v."periodStart" >= ${`${selectedYear}-01-01`}::date
            AND v."periodStart" < ${`${selectedYear + 1}-01-01`}::date)
          OR (${NATIVE_INTERVAL_SQL} AND ${NATIVE_START_SQL} >= ${`${selectedYear}-01-01`}::date
            AND ${NATIVE_START_SQL} < ${`${selectedYear + 1}-01-01`}::date)
          OR (${EXACT_METER_INTERVAL_SQL}
            AND v."periodStart" < ((${`${selectedYear + 1}-01-01`}::timestamp AT TIME ZONE 'Europe/Paris') AT TIME ZONE 'UTC')
            AND v."periodEnd" > ((${`${selectedYear}-01-01`}::timestamp AT TIME ZONE 'Europe/Paris') AT TIME ZONE 'UTC'))
        )
        AND c."pointPrelevementId" IS NOT NULL
        AND c."instructionStatus" <> 'REJECTED'
        ${COMPLETED_DASHBOARD_SOURCE_SQL}
        AND p."deletedAt" IS NULL
        AND EXISTS (
          SELECT 1
          FROM "PointPrelevementZone" ppz
          WHERE ppz."pointPrelevementId" = p.id
            AND ppz."zoneId" IN (${getZoneIdsSql(zoneIds)})
        )
        ${getWaterBodyTypesSql(selectedWaterBodyTypes)}
        ${getVisibleUsageSql()}
      GROUP BY 1, 2, 3, 4, 5, 6, 7
      ORDER BY month ASC, "usageCode" ASC
    `),
    getExpectedVolumeUsages(zoneIds, selectedYear, selectedWaterBodyTypes, {client})
  ])

  return buildVolumeCharts(rows, selectedYear, expectedUsages)
}

export async function buildDashboardMapPayload({
  requestedZoneId,
  requestedZoneCodes,
  scope,
  user
}, {
  getMapPointScope = getDashboardMapPointScope,
  listPoints = listDashboardPoints,
  resolveZoneSelection = resolveDashboardZoneSelection
} = {}) {
  const mapScope = parseDashboardMapScope(scope)
  const pointScope = getMapPointScope(user)

  if (mapScope === 'activity') {
    const dashboardScope = getDashboardScope(user)
    if (dashboardScope === 'TERRITORY') {
      throw createHttpError(403, 'Le périmètre activity est réservé aux déclarants et collecteurs.')
    }

    const points = await listPoints([], {
      ...pointScope,
      requireZoneFilter: false
    })

    return {
      scope: mapScope,
      selectedZoneId: null,
      selectedZoneCodes: [],
      unknownZoneCodes: [],
      capabilities: getDashboardMapCapabilities(user),
      points
    }
  }

  const selection = await resolveZoneSelection(user, requestedZoneCodes, {pointScope, requestedZoneId})
  const zoneIds = selection.selectedZones.map(zone => zone.id)
  const points = await listPoints(zoneIds, {
    ...pointScope
  })

  return {
    scope: mapScope,
    ...dashboardSelectionFields(selection),
    capabilities: getDashboardMapCapabilities(user, selection.selectedZones),
    points
  }
}

export async function getDashboardMapHandler(req, res) {
  const payload = await withRequestPerformancePhase(
    'dashboard_map',
    () => buildDashboardMapPayload({
      requestedZoneCodes: req.query.zones,
      requestedZoneId: req.query.zoneId,
      scope: req.query.scope,
      user: req.user
    })
  )

  res.json(payload)
}

function getTerritorialStatisticsReader(zoneIds, declarantUserIds, read) {
  if (!read || zoneIds.length !== 1 || declarantUserIds !== null) return (_filters, load) => load()
  return (filters, load) => read(JSON.stringify([zoneIds[0], ...filters]), load)
}

export async function buildDashboardTerritoryPayload({user, query = {}}, {
  getZoneRights = getAccessibleZoneRights,
  getPointData = getDashboardTerritoryPointData,
  getPeriods = getDeclarationPeriodOptions,
  getRegistered = getRegisteredPoints,
  getYears = getVolumeYearOptions,
  getVolumes = getVolumesByUsage,
  getOriginVolumes = getOriginDashboardVolumes,
  getExpectedUsages = getExpectedVolumeUsages,
  loadExploitations = loadDashboardUsageExploitations,
  readStatistics,
  perf = createDashboardPerfLogger()
} = {}) {
  const sections = parseDashboardSections(query.sections)
  const includePoints = parseDashboardIncludePoints(
    query.includePoints === undefined && query.sections !== undefined ? false : query.includePoints
  )
  const time = (phase, label, action) => withRequestPerformancePhase(phase, () => perf.time(label, action))
  const pointScope = getDashboardMapPointScope(user)
  const {declarantUserIds} = pointScope
  const scope = getDashboardScope(user)
  const selection = await time('dashboard_rights', 'accessible-zone-rights', () =>
    resolveDashboardZoneSelection(user, query.zones, {requestedZoneId: query.zoneId, pointScope, getZoneRights}))
  const zoneIds = selection.selectedZones.map(zone => zone.id)
  const selectedWaterBodyTypes = parseWaterBodyTypes(
    query.waterBodyTypes,
    query.waterBodyType
  )
  const selectedPeriodType = parseDeclarationPeriodType(query.periodType)
  const shouldLoadActivityPoints = scope === 'DECLARANT' || scope === 'COLLECTOR'
  const declarationStatsDeclarantUserIds = shouldLoadActivityPoints ? null : declarantUserIds

  // Share only identical exploitation scopes within this request. In particular,
  // declarant metrics and territorial declaration statistics are not equivalent.
  const exploitationLoads = new Map()
  const loadSharedExploitations = (ids, options) => {
    const key = JSON.stringify([
      [...ids].sort(), options.collecteurUserId ?? null, options.declarantUserIds?.toSorted() ?? null, options.flowType ?? null
    ])
    if (!exploitationLoads.has(key)) exploitationLoads.set(key, loadExploitations(ids, options))
    return exploitationLoads.get(key)
  }

  const loadMetrics = async () => {
    const pointData = await time('dashboard_points', 'point-data', () => getPointData({
      ...pointScope, includePoints, shouldLoadActivityPoints, zoneIds
    }, {
      getDistribution: (ids, options) => getUsageDistribution(ids, {
        ...options, loadExploitations: loadSharedExploitations
      })
    }))
    return {
      metrics: {totalPoints: pointData.totalPoints, usageDistribution: pointData.usageDistribution},
      activityPoints: pointData.activityPoints,
      points: pointData.points
    }
  }
  const readTerritorial = getTerritorialStatisticsReader(zoneIds, declarationStatsDeclarantUserIds, readStatistics)
  const loadRegistered = async () => {
    const requestedPeriodKey = parseDeclarationPeriodKey(query.period, selectedPeriodType)
    const currentPeriodKey = getDeclarationPeriodKey(selectedPeriodType)
    const usesCurrentPeriod = !requestedPeriodKey || requestedPeriodKey === currentPeriodKey
    const readRegistered = period => readTerritorial(['registered', selectedPeriodType, period], () =>
      time('dashboard_registered', 'registered-prelevements', () => getRegistered(zoneIds, selectedPeriodType, period, {
        declarantUserIds: declarationStatsDeclarantUserIds,
        loadExploitations: loadSharedExploitations
      })))
    // Period choices are shared by all selections of the same granularity.
    // The current figures can start before the historical inventory completes.
    const [periodOptions, currentRegistered] = await Promise.all([
      readTerritorial(['periods', selectedPeriodType, currentPeriodKey], () =>
        time('dashboard_periods', 'declaration-period-options', () => getPeriods(zoneIds, selectedPeriodType, {
          declarantUserIds: declarationStatsDeclarantUserIds
        }))),
      usesCurrentPeriod ? readRegistered(currentPeriodKey) : null
    ])
    const selectedPeriodKey = periodOptions.some(option => option.value === requestedPeriodKey)
      ? requestedPeriodKey
      : currentPeriodKey
    const {byUsage, pointIds, missingPointIds} = usesCurrentPeriod ? currentRegistered : await readRegistered(selectedPeriodKey)
    const totalPointsCount = pointIds.length
    const missingPointsCount = missingPointIds.length
    const canListMissingPoints = missingPointsCount > 0 && await canListRegisteredPoints(user, selection.selectedZones, pointIds)
    return {registeredPrelevements: {
      selectedPeriodType, selectedPeriod: selectedPeriodKey, periodOptions, byUsage, canListMissingPoints,
      totalPointsCount, missingPointsCount, declaredPointsCount: totalPointsCount - missingPointsCount
    }}
  }
  const loadVolumes = async () => {
    if (query.origin !== undefined) {
      const {origin, flowType = 'PRELEVEMENT', year} = query
      return readTerritorial(['origin', origin, flowType, typeof year, year], async () => {
        const {usageRows, ...selection} = await time('dashboard_volumes', 'volumes-by-origin', () =>
          getOriginVolumes(zoneIds, {origin, flowType, year}, {
            readObservations: load => readTerritorial(['observations', flowType, typeof year, year], load)
          }))
        const expected = selection.selectedYear !== null && selection.selectedOrigin !== null
          ? await getExpectedUsages(zoneIds, selection.selectedYear, null, {origin: selection.selectedOrigin, flowType: selection.flowType})
          : []
        const charts = selection.selectedYear === null ? {} : buildVolumeCharts(usageRows, selection.selectedYear, expected, {byOrigin: true})
        return {volumesByUsage: {...selection, charts}}
      })
    }

    const requestedYear = parseYear(query.year)
    const currentYear = new Date().getUTCFullYear()
    const usesCurrentYear = !requestedYear || requestedYear === currentYear
    const readVolumes = year => time('dashboard_volumes', 'volumes-by-usage', () => getVolumes(zoneIds, year, selectedWaterBodyTypes))
    const [yearOptions, currentCharts] = await Promise.all([
      time('dashboard_years', 'volume-year-options', () => getYears(zoneIds, selectedWaterBodyTypes)),
      usesCurrentYear ? readVolumes(currentYear) : null
    ])
    const selectedYear = yearOptions.includes(requestedYear) ? requestedYear : currentYear
    const charts = usesCurrentYear ? currentCharts : await readVolumes(selectedYear)
    return {volumesByUsage: {
      selectedYear, yearOptions, selectedWaterBodyTypes: selectedWaterBodyTypes ?? WATER_BODY_TYPE_VALUES, charts
    }}
  }
  const parts = await Promise.all([
    sections.has('metrics') ? loadMetrics() : {},
    sections.has('registeredPrelevements') ? loadRegistered() : {},
    sections.has('volumesByUsage') ? loadVolumes() : {}
  ])

  const payload = {
    scope,
    zones: selection.accessibleZones,
    ...dashboardSelectionFields(selection),
    ...Object.assign({}, ...parts)
  }

  perf.log(payload)
  return payload
}

export async function getDashboardTerritoryHandler(req, res) {
  res.json(await buildDashboardTerritoryPayload({user: req.user, query: req.query}, {readStatistics: startDashboardStatisticsRequest()}))
}
