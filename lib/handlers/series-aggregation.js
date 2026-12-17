import Joi from 'joi'
import {resourceIdSchema} from '../validation/resource-id.js'
import createHttpError from 'http-errors'
import {getISOWeek, getISOWeekYear, parseISO} from 'date-fns'
import {min, max} from 'lodash-es'
import * as Sentry from '@sentry/node'
import {Prisma} from '@prisma/client'

import {prisma} from '../../db/prisma.js'
import {NON_REJECTED_CHUNK_INSTRUCTION_STATUSES} from '../constants/chunk-statuses.js'
import {
  getCompatibleMetricTypeCodes,
  inferFlowTypeFromLegacyMetricTypeCode,
  isIndexMetricTypeCode,
  normalizeMetricTypeCode
} from '../constants/metric-type-codes.js'
import {POINT_FLOW_TYPE_VALUES} from '../constants/point-flow-types.js'

import {withRequestPerformancePhase} from '../util/request-performance.js'

import {getAggregationSeriesScope, getMeterSeriesChunkScope} from '../models/series.js'
import {buildAggregationChunkScope} from '../models/aggregation-scope.js'
import {CHUNK_VALUE_SUMMARY_VERSION} from '../services/chunk-value-summaries.js'
import {getMeterReadingSeries, METER_READING_SERIES_WARNING} from '../models/meter-reading-series.js'
import {nativeBusinessDateBoundary} from '../util/native-temporal.js'
import {meterBusinessDateBoundary} from '../services/meter-core.js'

import {
  parametersConfig,
  getDefaultOperator,
  validateOperatorForParameter,
  ALL_FREQUENCIES,
  DAILY_FREQUENCY
} from '../parameters-config.js'

function validateUuidList(value, helpers) {
  const ids = value.split(',')
  const schema = resourceIdSchema

  for (const id of ids) {
    const {error} = schema.validate(id)
    if (error) {
      return helpers.error('any.invalid')
    }
  }

  return value
}

/**
 * Schéma Joi
 */
const aggregatedSeriesQuerySchema = Joi.object({
  exploitationId: resourceIdSchema,
  view: Joi.string().valid('chart'),
  pointIds: Joi.string()
    .custom(validateUuidList)
    .messages({
      'string.base': 'Le paramètre pointIds doit être une chaîne de caractères',
      'string.empty': 'Le paramètre pointIds ne peut pas être vide',
      'any.invalid': 'Le paramètre pointIds doit être une liste d\'UUID v4 ou v5 séparés par des virgules'
    }),

  preleveurId: resourceIdSchema, // DeclarantUserId

  collecteurId: resourceIdSchema, // DeclarantUserId collecteur

  sourceId: Joi.string().uuid({version: 'uuidv4'}),

  meterId: resourceIdSchema,
  cursor: resourceIdSchema,
  limit: Joi.number().integer().min(1).max(5000),

  metricTypeCode: Joi.string().required().messages({
    'string.base': 'Le paramètre metricTypeCode doit être une chaîne de caractères',
    'string.empty': 'Le paramètre metricTypeCode est obligatoire',
    'any.required': 'Le paramètre metricTypeCode est obligatoire'
  }),

  pointFlowType: Joi.string().valid(...POINT_FLOW_TYPE_VALUES),

  spatialOperator: Joi.string().valid('sum', 'mean', 'min', 'max'),
  temporalOperator: Joi.string().valid('sum', 'mean', 'min', 'max', 'raw'),

  aggregationFrequency: Joi.string()
    .valid(...ALL_FREQUENCIES, 'instantaneous')
    .default(DAILY_FREQUENCY)
    .messages({
      'string.base': 'Le paramètre aggregationFrequency doit être une chaîne de caractères',
      'any.only': `Le paramètre aggregationFrequency doit être l'un des suivants: ${ALL_FREQUENCIES.join(', ')}`
    }),

  startDate: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/),
  endDate: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/)
})
  .or('pointIds', 'preleveurId', 'collecteurId', 'sourceId')
  .messages({
    'object.missing': 'Vous devez fournir au moins pointIds, preleveurId, collecteurId ou sourceId'
  })

export function validateQueryParams(query) {
  const {error, value} = aggregatedSeriesQuerySchema.validate(query, {
    abortEarly: false,
    stripUnknown: true
  })

  if (error) {
    const messages = error.details.map(d => d.message)
    throw createHttpError(400, messages.join('. '))
  }

  const requestedMetricTypeCode = value.metricTypeCode
  const normalizedMetricTypeCode = normalizeMetricTypeCode(requestedMetricTypeCode)
  if (value.meterId) {
    if (!isIndexMetricTypeCode(normalizedMetricTypeCode) || value.sourceId || value.spatialOperator
      || (value.temporalOperator && value.temporalOperator !== 'raw')
      || (query.aggregationFrequency && value.aggregationFrequency !== 'instantaneous')) {
      throw createHttpError(400, 'Une série compteur exige index, raw et instantaneous, sans source ni agrégation spatiale.')
    }
    value.temporalOperator = 'raw'
    value.aggregationFrequency = 'instantaneous'
  } else if (value.cursor || value.limit !== undefined || value.temporalOperator === 'raw' || value.aggregationFrequency === 'instantaneous') {
    throw createHttpError(400, 'Les paramètres de lecture brute et de pagination exigent meterId.')
  }
  return {
    ...value,
    metricTypeCode: normalizedMetricTypeCode,
    pointFlowType: value.pointFlowType ?? inferFlowTypeFromLegacyMetricTypeCode(requestedMetricTypeCode)
  }
}

function validateDate(dateString, paramName) {
  if (!dateString) {
    return null
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateString)) {
    throw createHttpError(400, `Le paramètre ${paramName} doit être au format YYYY-MM-DD`)
  }

  const d = new Date(dateString)
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== dateString) {
    throw createHttpError(400, `Le paramètre ${paramName} est une date invalide`)
  }

  return dateString
}

/**
 * Resolve points (UUID only)
 */
const AGGREGATION_POINT_SELECT = {id: true, name: true, flowType: true}

async function resolvePointIds(pointIds, client) {
  // Explicit point IDs historically include deleted points. Preserve both that
  // contract and caller order while replacing one query per point with a batch.
  const points = await client.pointPrelevement.findMany({
    where: {id: {in: [...new Set(pointIds)]}},
    select: AGGREGATION_POINT_SELECT
  })
  const byId = new Map(points.map(point => [point.id.toLowerCase(), point]))
  const found = []
  const notFound = []
  for (const pointId of pointIds) {
    const point = byId.get(pointId.toLowerCase())
    if (point) found.push({id: point.id, point})
    else notFound.push(pointId)
  }
  return {found, notFound}
}

async function assertAggregationDeclarant(declarantUserId, label, client) {
  const declarant = await client.user.findFirst({
    where: {id: declarantUserId, role: 'DECLARANT', deletedAt: null},
    select: {id: true}
  })
  if (!declarant) throw createHttpError(404, `${label} non trouvé: ${declarantUserId}`)
}

async function resolveDeclarantPoints(declarantUserId, client) {
  await assertAggregationDeclarant(declarantUserId, 'Déclarant', client)
  // Include every exploitation, including closed ones, but exclude deleted
  // points exactly as getPointsFromDeclarant did for this derived scope.
  const points = await client.pointPrelevement.findMany({
    where: {deletedAt: null, declarants: {some: {declarantUserId}}},
    select: AGGREGATION_POINT_SELECT
  })
  return {found: points.map(point => ({id: point.id, point})), notFound: []}
}

async function resolveCollecteurPoints(collecteurUserId, client) {
  await assertAggregationDeclarant(collecteurUserId, 'Collecteur', client)

  const links = await client.declarantCollecteurExploitation.findMany({
    where: {collecteurUserId},
    select: {
      exploitation: {
        select: {
          pointPrelevement: {
            select: {
              id: true,
              name: true,
              flowType: true
            }
          }
        }
      }
    }
  })

  const pointsById = new Map()

  for (const link of links) {
    const point = link.exploitation?.pointPrelevement

    if (point?.id && !pointsById.has(point.id)) {
      pointsById.set(point.id, {id: point.id, point})
    }
  }

  return {found: [...pointsById.values()], notFound: []}
}

async function resolveSourcePoints(sourceId, client) {
  // Points présents dans la source via chunks liés (uniquement ceux liés à un pointPrelevementId)
  const chunks = await client.chunk.findMany({
    where: {
      sourceId,
      pointPrelevementId: {not: null},
      instructionStatus: {in: NON_REJECTED_CHUNK_INSTRUCTION_STATUSES},
      source: {
        status: 'COMPLETED'
      }
    },
    distinct: ['pointPrelevementId'],
    select: {pointPrelevementId: true}
  })

  const ids = chunks.map(c => c.pointPrelevementId).filter(Boolean)
  if (ids.length === 0) {
    return {found: [], notFound: []}
  }

  const points = await client.pointPrelevement.findMany({
    where: {id: {in: ids}, deletedAt: null},
    select: {id: true, name: true, flowType: true}
  })

  const found = points.map(p => ({id: p.id, point: {name: p.name, flowType: p.flowType}}))
  return {found, notFound: []}
}

export function filterPointsByIds(availablePoints, requestedIds) {
  const pointsById = new Map(availablePoints.map(p => [p.id, p]))
  const found = []
  const notFound = []

  for (const id of requestedIds) {
    const p = pointsById.get(id)
    if (p) {
      found.push(p)
    } else {
      notFound.push(id)
    }
  }

  return {found, notFound}
}

/**
 * Résolution des points pour agrégation
 * Supporte désormais le cas sourceId-only (sans pointIds / preleveurId)
 */
export async function resolvePointsForAggregation({pointIdsStr, preleveurId, collecteurId, sourceId}, {client = prisma} = {}) {
  if (preleveurId && pointIdsStr) {
    const requested = pointIdsStr.split(',')
    const {found: declarantPoints} = await resolveDeclarantPoints(preleveurId, client)
    const {found, notFound} = filterPointsByIds(declarantPoints, requested)

    if (found.length === 0) {
      throw createHttpError(
        404,
        `Aucun point trouvé pour le déclarant ${preleveurId} avec les identifiants: ${requested.join(', ')}`
      )
    }

    return {resolvedPoints: found, notFound}
  }

  if (collecteurId && pointIdsStr) {
    const requested = pointIdsStr.split(',')
    const {found: collecteurPoints} = await resolveCollecteurPoints(collecteurId, client)
    const {found, notFound} = filterPointsByIds(collecteurPoints, requested)

    if (found.length === 0) {
      throw createHttpError(
        404,
        `Aucun point trouvé pour le collecteur ${collecteurId} avec les identifiants: ${requested.join(', ')}`
      )
    }

    return {resolvedPoints: found, notFound}
  }

  if (pointIdsStr) {
    const ids = pointIdsStr.split(',')
    const {found, notFound} = await resolvePointIds(ids, client)

    if (found.length === 0) {
      throw createHttpError(404, `Aucun point de prélèvement trouvé pour: ${ids.join(', ')}`)
    }

    return {resolvedPoints: found, notFound}
  }

  if (preleveurId) {
    const {found, notFound} = await resolveDeclarantPoints(preleveurId, client)
    return {resolvedPoints: found, notFound}
  }

  if (collecteurId) {
    const {found, notFound} = await resolveCollecteurPoints(collecteurId, client)
    return {resolvedPoints: found, notFound}
  }

  if (sourceId) {
    const {found, notFound} = await resolveSourcePoints(sourceId, client)
    return {resolvedPoints: found, notFound}
  }

  throw createHttpError(400, 'Vous devez fournir au moins pointIds, preleveurId, collecteurId ou sourceId')
}

export async function assertResolvedPointsAccess(
  user,
  resolvedPoints,
  permittedZoneIds = [],
  {
    allowPartialInstructorScope = false,
    client = prisma
  } = {}
) {
  if (user.role === 'ADMIN' || resolvedPoints.length === 0) {
    return resolvedPoints
  }

  const pointIds = resolvedPoints.map(point => point.id)

  if (user.role === 'INSTRUCTOR') {
    const rows = await client.pointPrelevementZone.findMany({
      where: {
        pointPrelevementId: {in: pointIds},
        zoneId: {in: permittedZoneIds}
      },
      select: {pointPrelevementId: true},
      distinct: ['pointPrelevementId']
    })
    const allowedPointIds = new Set(rows.map(row => row.pointPrelevementId))

    if (!allowPartialInstructorScope && pointIds.some(pointId => !allowedPointIds.has(pointId))) {
      throw createHttpError(403, 'Un ou plusieurs points ne font pas partie de votre périmètre de consultation.')
    }

    return allowPartialInstructorScope
      ? resolvedPoints.filter(point => allowedPointIds.has(point.id))
      : resolvedPoints
  }

  if (user.role === 'DECLARANT') {
    const rows = await client.pointPrelevement.findMany({
      where: {
        id: {in: pointIds},
        OR: [
          {declarants: {some: {declarantUserId: user.id}}},
          {
            declarants: {
              some: {
                collecteurs: {some: {collecteurUserId: user.id}}
              }
            }
          }
        ]
      },
      select: {id: true}
    })
    const allowedPointIds = new Set(rows.map(row => row.id))

    if (pointIds.some(pointId => !allowedPointIds.has(pointId))) {
      throw createHttpError(403, 'Un ou plusieurs points ne sont pas rattachés à votre compte.')
    }

    return resolvedPoints
  }

  throw createHttpError(403, 'Droits insuffisants.')
}

export async function scopeResolvedPointsForAggregation({
  user,
  resolvedPoints,
  permittedZoneIds = [],
  pointIdsStr,
  preleveurId,
  collecteurId,
  sourceId,
  client = prisma
}) {
  let allowPartialInstructorScope = !pointIdsStr && Boolean(preleveurId || collecteurId)

  // A physical meter publication can span several territories. A source-only
  // request may intersect those territories, but only after checking the real
  // publication and EVERY chunk in storage, never a caller-supplied marker.
  // Explicit points and ordinary/mixed sources retain the strict legacy ACL.
  if (user.role === 'INSTRUCTOR' && sourceId && !pointIdsStr && !preleveurId && !collecteurId && resolvedPoints.length > 0) {
    allowPartialInstructorScope = Boolean(await client.source.findFirst({
      where: {
        id: sourceId,
        type: 'API',
        status: 'COMPLETED',
        meterPublication: {isNot: null},
        chunks: {some: {calculationStrategy: 'METER'}, every: {calculationStrategy: 'METER'}}
      },
      select: {id: true}
    }))
  }

  return assertResolvedPointsAccess(user, resolvedPoints, permittedZoneIds, {
    allowPartialInstructorScope,
    client
  })
}

function isValidValue(value) {
  return value !== null && value !== undefined && !Number.isNaN(value) && Number.isFinite(value)
}

const DAY_IN_MILLISECONDS = 24 * 60 * 60 * 1000

function toUtcDayStart(date) {
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
}

/**
 * Référence JavaScript de la règle appliquée par la requête SQL d'agrégation :
 * un cumul est réparti au prorata du chevauchement de chaque jour avec sa
 * période source. Le dénominateur reste toujours la période source complète.
 */
export function distributeCumulativeValueByDay({
  periodStart,
  periodEnd,
  value,
  startDate,
  endDate
}) {
  const sourceStart = new Date(periodStart)
  const sourceEnd = new Date(periodEnd)
  const numericValue = Number(value)

  if (
    Number.isNaN(sourceStart.getTime())
    || Number.isNaN(sourceEnd.getTime())
    || sourceEnd <= sourceStart
    || !Number.isFinite(numericValue)
  ) {
    return []
  }

  const requestedStart = startDate ? new Date(`${startDate}T00:00:00.000Z`) : null
  const requestedEnd = endDate
    ? new Date(new Date(`${endDate}T00:00:00.000Z`).getTime() + DAY_IN_MILLISECONDS)
    : null
  const visibleStart = requestedStart && requestedStart > sourceStart ? requestedStart : sourceStart
  const visibleEnd = requestedEnd && requestedEnd < sourceEnd ? requestedEnd : sourceEnd

  if (visibleEnd <= visibleStart) {
    return []
  }

  const sourceDuration = sourceEnd.getTime() - sourceStart.getTime()
  const contributions = []

  for (
    let bucketStart = toUtcDayStart(visibleStart);
    bucketStart < visibleEnd.getTime();
    bucketStart += DAY_IN_MILLISECONDS
  ) {
    const bucketEnd = bucketStart + DAY_IN_MILLISECONDS
    const overlapStart = Math.max(sourceStart.getTime(), visibleStart.getTime(), bucketStart)
    const overlapEnd = Math.min(sourceEnd.getTime(), visibleEnd.getTime(), bucketEnd)

    if (overlapEnd > overlapStart) {
      contributions.push({
        date: new Date(bucketStart).toISOString().slice(0, 10),
        value: numericValue * (overlapEnd - overlapStart) / sourceDuration
      })
    }
  }

  return contributions
}

const PERIOD_OPERATORS = new Map([
  ['sum', 'sum(total)'],
  ['mean', 'sum(total) / sum(n)'],
  ['min', 'min(lo)'],
  ['max', 'max(hi)']
])

function periodBucketsSql(aggregationFrequency, temporalOperator, flow) {
  const period = getSqlPeriodExpression('bucket_date', aggregationFrequency)
  const aggregate = PERIOD_OPERATORS.get(temporalOperator)
  if (!aggregate) throw new Error(`Opérateur inconnu: ${temporalOperator}`)
  const temporal = temporalOperator === 'mean' ? 'avg' : temporalOperator
  if (!flow) {
    // Preserve the existing daily float and deterministic summation order
    // of instantaneous measurements. Keep cumulative volumes as decimals.
    const cast = temporalOperator === 'sum' ? '' : '::float8'
    const order = temporalOperator === 'mean' ? ' ORDER BY bucket_date' : ''
    return `SELECT ${period} AS date, ${temporal}(daily_value${order})::float8 AS value
      FROM (
        SELECT bucket_date, (${aggregate})${cast} AS daily_value
        FROM days GROUP BY bucket_date
      ) by_day GROUP BY date`
  }

  // Réunion: reduce readings in each series and day, then sum the series.
  // Every observed day has equal weight in a longer period. Group successive
  // chunks using the same two dimensions as nativeDimension at ingestion.
  return `SELECT ${period} AS date, ${temporal}(daily_flow)::float8 AS value
    FROM (
      SELECT bucket_date, sum(series_flow) AS daily_flow
      FROM (
        SELECT bucket_date, ${aggregate} AS series_flow
        FROM days d JOIN "Chunk" c ON c.id = d."chunkId"
        GROUP BY bucket_date, c."pointPrelevementId", c."preleveurUserId", c."flowType",
          NULLIF(btrim(c.metadata->>'detailPointSuivi'), ''),
          CASE WHEN btrim(c.metadata->>'profondeur') ~ '^[+-]?[0-9]+([.][0-9]+)?$'
            THEN trim_scale((c.metadata->>'profondeur')::numeric)::text
            ELSE NULLIF(btrim(c.metadata->>'profondeur'), '') END
      ) by_series GROUP BY bucket_date
    ) by_day GROUP BY date`
}

function getSqlPeriodExpression(dateColumn, frequency) {
  switch (frequency) {
    case '15 minutes':
    case '1 hour':
    case '6 hours':
    case '1 day': {
      return `to_char(${dateColumn}, 'YYYY-MM-DD')`
    }

    case '1 week': {
      return `to_char(${dateColumn}, 'IYYY-"W"IW')`
    }

    case '1 month': {
      return `to_char(${dateColumn}, 'YYYY-MM')`
    }

    case '1 quarter': {
      return `concat(extract(year from ${dateColumn})::int, '-Q', extract(quarter from ${dateColumn})::int)`
    }

    case '1 year': {
      return `to_char(${dateColumn}, 'YYYY')`
    }

    default: {
      throw new Error(`Fréquence d'agrégation inconnue: ${frequency}`)
    }
  }
}

function buildDateFilter({startDate, endDate}, params, {overlap = false} = {}) {
  const filters = []
  const bound = expression => `(CASE WHEN c.metadata->>'nativeTemporal' = 'true'
      THEN ((${expression})::timestamp AT TIME ZONE 'Indian/Reunion') AT TIME ZONE 'UTC'
      WHEN ${overlap ? 'true' : 'false'} AND c."calculationStrategy" = 'METER' AND cv.frequency = 'irregular'
      THEN ((${expression})::timestamp AT TIME ZONE 'Europe/Paris') AT TIME ZONE 'UTC'
      ELSE (${expression})::timestamp END)`

  if (startDate) {
    params.push(startDate)
    filters.push(overlap
      ? `cv."periodEnd" > ${bound(`$${params.length}::date`)}`
      : `(CASE WHEN c.metadata->>'nativeTemporal' = 'true' THEN cv."periodStart" ELSE cv."periodEnd" END) >= ${bound(`$${params.length}::date`)}`)
  }

  if (endDate) {
    params.push(endDate)
    filters.push(overlap
      ? `cv."periodStart" < ${bound(`$${params.length}::date + interval '1 day'`)}`
      : `(CASE WHEN c.metadata->>'nativeTemporal' = 'true' THEN cv."periodStart" ELSE cv."periodEnd" END) < ${bound(`$${params.length}::date + interval '1 day'`)}`)
  }

  return filters.length > 0 ? ` AND ${filters.join(' AND ')}` : ''
}

function buildBucketDateFilter({startDate, endDate}, params) {
  const filters = []

  if (startDate) {
    params.push(startDate)
    filters.push(`buckets.bucket_date >= $${params.length}::date`)
  }

  if (endDate) {
    params.push(endDate)
    filters.push(`buckets.bucket_date < ($${params.length}::date + interval '1 day')`)
  }

  return filters.length > 0 ? ` AND ${filters.join(' AND ')}` : ''
}

function getComparableCreatedAt(item) {
  const createdAt = item?.createdAt
  if (!createdAt) {
    return 0
  }

  const parsed = createdAt instanceof Date ? createdAt : new Date(createdAt)
  const timestamp = parsed.getTime()
  return Number.isNaN(timestamp) ? 0 : timestamp
}

function pickLatestValueItem(items) {
  return [...items].sort((a, b) => {
    const createdAtDelta = getComparableCreatedAt(b) - getComparableCreatedAt(a)
    if (createdAtDelta !== 0) {
      return createdAtDelta
    }

    return String(b.id ?? '').localeCompare(String(a.id ?? ''))
  })[0]
}

function shouldDeduplicateSamePointIndexItems(items) {
  return items.every(item =>
    isIndexMetricTypeCode(item.metricTypeCode)
    && item.pointId
    && item.createdAt
  )
}

function deduplicateSamePointIndexItems(items) {
  const latestByPointId = new Map()

  for (const item of items) {
    const previousItem = latestByPointId.get(item.pointId)
    if (!previousItem || pickLatestValueItem([previousItem, item]) === item) {
      latestByPointId.set(item.pointId, item)
    }
  }

  return [...latestByPointId.values()]
}

export function deduplicateAndLimitRemarks(remarks, limit = 10) {
  if (!Array.isArray(remarks) || remarks.length === 0) {
    return []
  }

  return [...new Set(remarks)].slice(0, limit)
}

export function extractValuesAndRemarks(items) {
  const values = []
  const remarks = []

  if (!Array.isArray(items)) {
    return {values, remarks}
  }

  for (const item of items) {
    if (typeof item === 'number') {
      if (Number.isFinite(item)) {
        values.push(item)
      }

      continue
    }

    if (item && typeof item === 'object') {
      const {value, remark, remarks: itemRemarks} = item

      if (typeof value === 'number' && Number.isFinite(value)) {
        values.push(value)
      }

      if (remark) {
        remarks.push(remark)
      }

      if (Array.isArray(itemRemarks)) {
        remarks.push(...itemRemarks)
      }
    }
  }

  return {values, remarks}
}

export function applyAggregationOperator(items, operator) {
  if (!Array.isArray(items) || items.length === 0) {
    return null
  }

  const {values, remarks: allRemarks} = extractValuesAndRemarks(items)
  if (values.length === 0) {
    return null
  }

  let aggregatedValue
  switch (operator) {
    case 'sum': {
      aggregatedValue = values.reduce((acc, v) => acc + v, 0)
      break
    }

    case 'mean': {
      const s = values.reduce((acc, v) => acc + v, 0)
      aggregatedValue = s / values.length
      break
    }

    case 'min': {
      aggregatedValue = min(values)
      break
    }

    case 'max': {
      aggregatedValue = max(values)
      break
    }

    default: {
      throw new Error(`Opérateur inconnu: ${operator}`)
    }
  }

  const result = {value: aggregatedValue}

  if (allRemarks.length > 0) {
    const uniqueRemarks = deduplicateAndLimitRemarks(allRemarks, 10)
    if (uniqueRemarks.length > 0) {
      result.remarks = uniqueRemarks
    }
  }

  return result
}

/**
 * Daily-only extraction
 */
export function extractValuesFromDocument(valueDoc) {
  const value = valueDoc?.values?.value
  const remark = valueDoc?.values?.remark
  const date = valueDoc?.date

  if (!date || !isValidValue(value)) {
    return []
  }

  const res = {period: date, value}
  if (valueDoc.id) {
    res.id = valueDoc.id
  }

  if (valueDoc.createdAt) {
    res.createdAt = valueDoc.createdAt
  }

  if (remark) {
    res.remark = remark
  }

  return [res]
}

/**
 * Agrège spatialement les valeurs d'une période.
 */
export function aggregateSpatialValues(items, period, spatialOperator, temporalOperator) {
  if (spatialOperator === null) {
    const effectiveItems = shouldDeduplicateSamePointIndexItems(items)
      ? deduplicateSamePointIndexItems(items)
      : items

    if (effectiveItems.length === 1) {
      const it = effectiveItems[0]
      const result = {date: period, value: it.value}
      if (it.remarks) {
        result.remarks = it.remarks
      }

      return result
    }

    const aggregated = applyAggregationOperator(effectiveItems, temporalOperator)
    if (aggregated !== null) {
      const result = {date: period, value: aggregated.value}
      if (aggregated.remarks) {
        result.remarks = aggregated.remarks
      }

      return result
    }

    return null
  }

  const aggregated = applyAggregationOperator(items, spatialOperator)
  if (aggregated !== null) {
    const result = {date: period, value: aggregated.value}
    if (aggregated.remarks) {
      result.remarks = aggregated.remarks
    }

    return result
  }

  return null
}

export function extractPeriod(date, frequency) {
  if (frequency === '1 month') {
    return date.slice(0, 7)
  }

  if (frequency === '1 quarter') {
    const year = date.slice(0, 4)
    const month = Number.parseInt(date.slice(5, 7), 10)
    const quarter = Math.ceil(month / 3)
    return `${year}-Q${quarter}`
  }

  if (frequency === '1 year') {
    return date.slice(0, 4)
  }

  if (frequency === '1 week') {
    // Use ISO week keys to keep weekly buckets stable across year boundaries.
    const d = parseISO(`${date.slice(0, 10)}T12:00:00.000Z`)
    if (Number.isNaN(d.getTime())) {
      return date.slice(0, 10)
    }

    const y = getISOWeekYear(d)
    const w = getISOWeek(d)
    return `${y}-W${String(w).padStart(2, '0')}`
  }

  return date
}

export function aggregateDailyValuesToPeriod(dailyValues, frequency, operator) {
  if (frequency === '1 day') {
    return dailyValues
  }

  const valuesByPeriod = new Map()
  for (const item of dailyValues) {
    const period = extractPeriod(item.date, frequency)
    if (!valuesByPeriod.has(period)) {
      valuesByPeriod.set(period, [])
    }

    valuesByPeriod.get(period).push(item)
  }

  const aggregatedValues = []
  for (const [period, items] of valuesByPeriod.entries()) {
    const aggregated = applyAggregationOperator(items, operator)
    if (aggregated !== null) {
      const result = {date: period, value: aggregated.value}
      if (aggregated.remarks) {
        result.remarks = aggregated.remarks
      }

      aggregatedValues.push(result)
    }
  }

  aggregatedValues.sort((a, b) => a.date.localeCompare(b.date))
  return aggregatedValues
}

async function hasTemporalOverlap({chunkIds, metricTypeCode, startDate, endDate}) {
  const params = [chunkIds, getCompatibleMetricTypeCodes(metricTypeCode)]
  const dateFilter = buildDateFilter({startDate, endDate}, params)
  const sql = `
    SELECT EXISTS (
      SELECT 1
      FROM "ChunkValue" cv
      JOIN "Chunk" c ON c.id = cv."chunkId"
      JOIN "Source" publication_source ON publication_source.id = c."sourceId"
      WHERE publication_source.status = 'COMPLETED' AND c."instructionStatus" <> 'REJECTED'
        AND cv."chunkId" = ANY($1::uuid[])
        AND cv."metricTypeCode" = ANY($2::text[])
        ${dateFilter}
      GROUP BY c."pointPrelevementId", CASE WHEN c.metadata->>'nativeTemporal' = 'true'
        THEN concat(cv."periodStart", '/', cv."periodEnd", '/', cv.unit, '/', c.metadata->>'valueType')
        ELSE cv."periodEnd"::date::text END
      HAVING count(*) > 1
      LIMIT 1
    ) AS "hasOverlap"
  `

  const rows = await prisma.$queryRawUnsafe(sql, ...params)
  return Boolean(rows[0]?.hasOverlap)
}

function normalizeSqlValue(row) {
  const value = typeof row.value === 'number' ? row.value : Number(row.value)

  if (!Number.isFinite(value)) {
    return null
  }

  return {
    date: row.date,
    value
  }
}

function getCumulativeCalendarExpression(column) {
  return `CASE WHEN raw_values.exact_meter THEN raw_values."${column}" AT TIME ZONE 'UTC' AT TIME ZONE 'Europe/Paris' ELSE raw_values."${column}" END`
}

function getVolumeBucketDefinition(frequency) {
  switch (frequency) {
    case '1 week': return {unit: 'week', interval: '1 week'}
    case '1 month': return {unit: 'month', interval: '1 month'}
    case '1 quarter': return {unit: 'quarter', interval: '3 months'}
    case '1 year': return {unit: 'year', interval: '1 year'}
    default: return {unit: 'day', interval: '1 day'}
  }
}

function getCalendarWindowSql({startDate, endDate}, params) {
  let start = null
  let end = null
  if (startDate) {
    params.push(startDate)
    start = `$${params.length}::date::timestamp`
  }
  if (endDate) {
    params.push(endDate)
    end = `($${params.length}::date + interval '1 day')`
  }
  return {start, end}
}

// sum(sum(daily contributions)) is additive: intersect directly with the
// requested calendar buckets without expanding an annual volume into 365 rows.
// Only sum/sum cumuls use this path; means, extrema and index deduplication keep
// the existing daily semantics. Source durations always remain uncut.
function buildCumulativeBucketSql({aggregationFrequency, window}) {
  const {unit, interval} = getVolumeBucketDefinition(aggregationFrequency)
  const calendarStart = getCumulativeCalendarExpression('periodStart')
  const calendarEnd = getCumulativeCalendarExpression('periodEnd')
  const visibleStart = window.start ? `greatest(${calendarStart}, ${window.start})` : calendarStart
  const visibleEnd = window.end ? `least(${calendarEnd}, ${window.end})` : calendarEnd
  const bucketStart = window.start ? `greatest(buckets.bucket_date, ${window.start})` : 'buckets.bucket_date'
  const bucketEnd = window.end ? `least(buckets.bucket_date + interval '${interval}', ${window.end})` : `buckets.bucket_date + interval '${interval}'`
  const periodExpression = getSqlPeriodExpression('buckets.bucket_date', aggregationFrequency)

  const nativePeriod = getSqlPeriodExpression('raw_values."periodStart" AT TIME ZONE \'UTC\' AT TIME ZONE \'Indian/Reunion\'', aggregationFrequency)
  return `
    SELECT date, sum(value)::float8 AS value FROM (
    SELECT ${periodExpression} AS date,
      sum(raw_values.value * extract(epoch FROM (
        least(raw_values."periodEnd", bounds.bucket_end)
        - greatest(raw_values."periodStart", bounds.bucket_start)
      )) / nullif(extract(epoch FROM (raw_values."periodEnd" - raw_values."periodStart")), 0))::float8 AS value
    FROM raw_values
    CROSS JOIN LATERAL generate_series(
      date_trunc('${unit}', ${visibleStart}),
      date_trunc('${unit}', (${visibleEnd}) - interval '1 millisecond'),
      interval '${interval}'
    ) AS buckets(bucket_date)
    CROSS JOIN LATERAL (
      SELECT CASE WHEN raw_values.exact_meter
        THEN ((${bucketStart}) AT TIME ZONE 'Europe/Paris') AT TIME ZONE 'UTC'
        ELSE ${bucketStart} END AS bucket_start,
        CASE WHEN raw_values.exact_meter
        THEN ((${bucketEnd}) AT TIME ZONE 'Europe/Paris') AT TIME ZONE 'UTC'
        ELSE ${bucketEnd} END AS bucket_end
    ) bounds
    WHERE NOT raw_values.native_temporal
      AND bounds.bucket_end > raw_values."periodStart" AND bounds.bucket_start < raw_values."periodEnd"
    GROUP BY date
    UNION ALL
    SELECT ${nativePeriod} AS date, sum(value)::float8 AS value FROM raw_values
    WHERE raw_values.native_temporal GROUP BY date
    ) contributions GROUP BY date ORDER BY date
  `
}

async function getCumulativeBucketValues({aggregationFrequency, chunkIds, endDate, metricTypeCode, startDate, client}) {
  const params = [chunkIds, getCompatibleMetricTypeCodes(metricTypeCode)]
  const dateFilter = buildDateFilter({startDate, endDate}, params, {overlap: true})
  const window = getCalendarWindowSql({startDate, endDate}, params)
  const rows = await client.$queryRawUnsafe(`
    WITH raw_values AS (
      SELECT cv."periodStart", cv."periodEnd", cv.value,
        (c."calculationStrategy" = 'METER' AND cv.frequency = 'irregular') AS exact_meter, COALESCE(c.metadata->>'nativeTemporal' = 'true', false) AS native_temporal
      FROM "ChunkValue" cv
      JOIN "Chunk" c ON c.id = cv."chunkId"
      JOIN "Source" publication_source ON publication_source.id = c."sourceId"
      WHERE publication_source.status = 'COMPLETED' AND c."instructionStatus" <> 'REJECTED'
        AND cv."chunkId" = ANY($1::uuid[])
        AND cv."metricTypeCode" = ANY($2::text[])
        AND cv."periodEnd" > cv."periodStart"
        ${dateFilter}
    )
    ${buildCumulativeBucketSql({aggregationFrequency, window})}
  `, ...params)
  return rows.map(normalizeSqlValue).filter(Boolean)
}

function cumulativeOverlapSql({startDate, endDate}) {
  const bound = date => Prisma.sql`CASE WHEN c.metadata->>'nativeTemporal' = 'true'
    THEN ((${date}) AT TIME ZONE 'Indian/Reunion') AT TIME ZONE 'UTC'
    WHEN c."calculationStrategy" = 'METER' AND cv.frequency = 'irregular'
    THEN ((${date}) AT TIME ZONE 'Europe/Paris') AT TIME ZONE 'UTC' ELSE ${date} END`
  // Constant bounds let PostgreSQL filter ChunkValue before joining Chunk.
  // They cover both UTC and Paris days; the exact per-strategy checks below
  // still decide visibility, including 23/25-hour days at DST transitions.
  return Prisma.sql`
    ${startDate ? Prisma.sql`AND cv."periodEnd" > LEAST(${startDate}::date::timestamp,
      (${startDate}::date::timestamp AT TIME ZONE 'Europe/Paris') AT TIME ZONE 'UTC',
      (${startDate}::date::timestamp AT TIME ZONE 'Indian/Reunion') AT TIME ZONE 'UTC')` : Prisma.empty}
    ${endDate ? Prisma.sql`AND cv."periodStart" < GREATEST(${endDate}::date + interval '1 day',
      ((${endDate}::date + interval '1 day') AT TIME ZONE 'Europe/Paris') AT TIME ZONE 'UTC')` : Prisma.empty}
    ${startDate ? Prisma.sql`AND cv."periodEnd" > (${bound(Prisma.sql`${startDate}::date::timestamp`)})` : Prisma.empty}
    ${endDate ? Prisma.sql`AND cv."periodStart" < (${bound(Prisma.sql`${endDate}::date + interval '1 day'`)})` : Prisma.empty}
  `
}

// Inspect only the chunks already selected under the existing publication,
// beneficiary, metric and date predicates. Do not join declarations per value.
const unverifiedDeclarationsSql = Prisma.sql`EXISTS (
  SELECT 1 FROM selected_chunks selected
  JOIN "Chunk" c ON c.id = selected."chunkId"
  JOIN "Source" s ON s.id = c."sourceId"
  JOIN "Declaration" d ON d.id = s."declarationId"
  WHERE d."verificationStatus" <> 'VERIFIE'
)`

async function hasUnverifiedDeclarations(chunkIds) {
  if (!chunkIds.length) return false
  const [result] = await prisma.$queryRaw`
    WITH selected_chunks AS (SELECT unnest(${chunkIds}::uuid[]) AS "chunkId")
    SELECT ${unverifiedDeclarationsSql} AS "hasUnverifiedDeclarations"`
  return result.hasUnverifiedDeclarations
}

// For a small number of points, select authorized chunks before looking up
// their values. OFFSET 0 keeps PostgreSQL from flattening the lateral lookup
// into a scan of all observations. Large territorial requests keep a free plan.
function usePointLookup(pointIds) {
  return pointIds?.length > 0 && pointIds.length <= 8
}

function scopedAggregationValues({scope, pointIds, metricCodes, chunks = Prisma.empty, values = Prisma.empty}) {
  const authorized = Prisma.sql`
    FROM "Chunk" c
    JOIN "Source" source ON source.id = c."sourceId"
    LEFT JOIN "PointPrelevement" point ON point.id = c."pointPrelevementId"`
  if (usePointLookup(pointIds)) {
    return Prisma.sql`
      FROM (SELECT c.id, c."calculationStrategy", c.metadata ${authorized}
        WHERE ${scope.where} ${chunks} OFFSET 0) c
      CROSS JOIN LATERAL (
        SELECT cv."chunkId", cv."metricTypeCode", cv.unit, cv.frequency, cv."periodStart", cv."periodEnd", cv.value
        FROM "ChunkValue" cv
        WHERE cv."chunkId" = c.id AND cv."metricTypeCode" IN (${metricCodes}) ${values}
        OFFSET 0
      ) cv`
  }
  return Prisma.sql`${authorized}
    JOIN "ChunkValue" cv ON cv."chunkId" = c.id
    WHERE ${scope.where} ${chunks} AND cv."metricTypeCode" IN (${metricCodes}) ${values}`
}

// For the declarant chart, use whole days covered in Réunion. Leave the
// denominator at the original duration even when zooming into a single week.
// The existing calendar bucket calculation then uses only the visible overlap.
function volumeChartPeriods(prorateNativeDays) {
  if (!prorateNativeDays) return Prisma.sql`"periodStart", "periodEnd", value, exact_meter, native_temporal`
  return Prisma.sql`
    CASE WHEN native_temporal
      THEN date_trunc('day', "periodStart" AT TIME ZONE 'UTC' AT TIME ZONE 'Indian/Reunion')
      ELSE "periodStart" END AS "periodStart",
    CASE WHEN native_temporal
      THEN date_trunc('day', ("periodEnd" - interval '1 millisecond') AT TIME ZONE 'UTC' AT TIME ZONE 'Indian/Reunion') + interval '1 day'
      ELSE "periodEnd" END AS "periodEnd",
    value, exact_meter, false AS native_temporal`
}

export function buildAuthorizedCumulativeAggregationQuery({
  pointIds = [], sourceId, exploitationId, preleveurId, collecteurId, user,
  metricTypeCode, pointFlowType, startDate, endDate, aggregationFrequency, prorateNativeDays = false
}) {
  const scope = buildAggregationChunkScope({pointIds, sourceId, exploitationId, preleveurId, collecteurId,
    user, pointFlowType, includeLegacyPreleveurFallback: true})
  const metricCodes = Prisma.join(getCompatibleMetricTypeCodes(metricTypeCode))
  const overlap = cumulativeOverlapSql({startDate, endDate})
  // Grouping and exact-period detection retain their legacy contracts. In
  // particular zero-duration values still count as series, and COMPUTED meter
  // periods use Paris bounds even when their frequency is not irregular.
  // The list of selected chunk IDs stays inside PostgreSQL, not in JS/Prisma.
  const bucketSql = buildCumulativeBucketSql({aggregationFrequency, window: {
    start: startDate ? '(SELECT start_date FROM request_window)' : null,
    end: endDate ? '(SELECT end_date FROM request_window)' : null
  }})
  return Prisma.sql`
    WITH ${scope.ctes === Prisma.empty ? Prisma.empty : Prisma.sql`${scope.ctes},`}
    request_window AS (
      SELECT ${startDate ?? null}::date::timestamp AS start_date,
        ${endDate ?? null}::date + interval '1 day' AS end_date
    ),
    selected_values AS MATERIALIZED (
      SELECT cv."chunkId", cv."metricTypeCode", cv.unit, cv.frequency,
        cv."periodStart", cv."periodEnd", cv.value,
        (c."calculationStrategy" = 'METER' AND cv.frequency = 'irregular') AS exact_meter, COALESCE(c.metadata->>'nativeTemporal' = 'true', false) AS native_temporal
      ${scopedAggregationValues({scope, pointIds, metricCodes, values: overlap,
        chunks: pointIds.length === 0 && !sourceId && !preleveurId ? Prisma.sql`AND false` : Prisma.empty})}
    ),
    selected_chunks AS (SELECT DISTINCT "chunkId" FROM selected_values),
    raw_values AS (
      SELECT ${volumeChartPeriods(prorateNativeDays)}
      FROM selected_values WHERE "periodEnd" > "periodStart"
    ),
    bucket_values AS (${Prisma.raw(bucketSql)})
    SELECT (SELECT count(*)::int FROM (
      SELECT "chunkId", "metricTypeCode", unit, frequency FROM selected_values GROUP BY 1, 2, 3, 4
    ) series) AS "seriesCount",
      ${unverifiedDeclarationsSql} AS "hasUnverifiedDeclarations",
      EXISTS (
        SELECT 1 FROM selected_chunks selected
        JOIN "Chunk" c ON c.id = selected."chunkId"
        JOIN "ChunkValue" cv ON cv."chunkId" = c.id
        WHERE c."calculationStrategy" = 'METER' AND cv."valueKind" = 'COMPUTED'
          AND cv."metricTypeCode" IN (${metricCodes})
          ${startDate ? Prisma.sql`AND cv."periodEnd" > (${startDate}::date::timestamp AT TIME ZONE 'Europe/Paris') AT TIME ZONE 'UTC'` : Prisma.empty}
          ${endDate ? Prisma.sql`AND cv."periodStart" < ((${endDate}::date + interval '1 day') AT TIME ZONE 'Europe/Paris') AT TIME ZONE 'UTC'` : Prisma.empty}
      ) AS "exactVolumesEstimated",
      COALESCE((SELECT jsonb_agg(jsonb_build_object('date', date, 'value', value) ORDER BY date) FROM bucket_values), '[]'::jsonb) AS values
  `
}

// PostgreSQL can spend more time compiling the fallback branches than
// reading a point's values. Never alter the pool or a caller-owned transaction.
export async function queryChartWithoutJit(client, query) {
  if (client !== prisma) return client.$queryRaw(query)
  const [, rows] = await client.$transaction([
    client.$executeRaw`SET LOCAL jit = off`,
    client.$queryRaw(query)
  ])
  return rows
}

export async function getAuthorizedCumulativeAggregation({client = prisma, ...options}) {
  if (!options.pointIds?.length && !options.sourceId && !options.preleveurId) {
    return {seriesCount: 0, exactVolumesEstimated: false, values: []}
  }
  const query = buildAuthorizedCumulativeAggregationQuery(options)
  const [result] = await (usePointLookup(options.pointIds) ? queryChartWithoutJit(client, query) : client.$queryRaw(query))
  return {
    seriesCount: Number(result.seriesCount),
    exactVolumesEstimated: result.exactVolumesEstimated,
    ...(result.seriesCount > 0 ? {hasUnverifiedDeclarations: result.hasUnverifiedDeclarations} : {}),
    values: result.values.map(normalizeSqlValue).filter(Boolean)
  }
}

// Some Réunion files supply the daily peak alongside the raw flow readings.
// Only the matching operator may use it, in the same point/day reduction as
// the raw readings. Never count the peak as another reading in a mean.
function mixedFlowCandidates(metricCodes, operator) {
  const extreme = {min: 'minimum', max: 'maximum'}[operator] ?? ''
  return Prisma.sql`
    SELECT c."chunkId", c."pointId", c."calculationStrategy", c.native, c.value_type,
      CASE WHEN c.value_type IN ('minimum', 'maximum') OR c.daily IS NULL THEN (
        SELECT CASE WHEN count(DISTINCT d.unit) = 1 AND bool_and(d.compatible) THEN jsonb_build_object(
          'version', 1, 'native', true, 'metric', min(d.metric), 'unit', min(d.unit),
          'days', COALESCE(jsonb_agg(jsonb_build_object(
            'day', d.day, 'n', d.n, 'total', d.total, 'hi', d.hi, 'lo', d.lo
          )) FILTER (WHERE c.value_type IN ('instantaneous', ${extreme})), '[]'::jsonb)
        ) END
        FROM (
          SELECT (cv."periodStart" AT TIME ZONE 'UTC' AT TIME ZONE 'Indian/Reunion')::date AS day,
            cv.unit, cv."metricTypeCode" AS metric, count(*) AS n, sum(cv.value) AS total, max(cv.value) AS hi, min(cv.value) AS lo,
            bool_and(CASE WHEN c.value_type = 'instantaneous' THEN cv."periodStart" = cv."periodEnd"
              ELSE cv.frequency = '1 day' AND cv."periodEnd" = cv."periodStart" + interval '1 day'
                AND (cv."periodStart" AT TIME ZONE 'UTC' AT TIME ZONE 'Indian/Reunion')::time = time '00:00'
            END) AS compatible
          FROM "ChunkValue" cv
          WHERE cv."chunkId" = c."chunkId" AND cv."metricTypeCode" IN (${metricCodes})
          GROUP BY 1, 2, 3
        ) d
      ) ELSE c.daily END AS daily
    FROM scoped_chunks c WHERE (SELECT mixed FROM flow_types)`
}

// Each eligible chunk contains one series. Validate its summary and read its
// days under the same snapshot as publication, permissions and verification.
// A miss always delegates the entire chart to the original, exact calculation.
export async function getDailyChartAggregation({client = prisma, ...options}) {
  const {pointIds, metricTypeCode, aggregationFrequency, spatialOperator, temporalOperator, startDate, endDate} = options
  if (!pointIds?.length || spatialOperator !== getDefaultOperator(metricTypeCode, 'spatial')) return null
  const config = parametersConfig[metricTypeCode]
  // Flows sum the individual point aggregates. Piezometric levels pool the
  // observations of all points per day, with overlap checks per point.
  const multiple = pointIds.length > 1
  if (multiple && ((!options.preleveurId && !options.collecteurId)
    || (spatialOperator !== 'sum' && metricTypeCode !== 'niveau piézométrique')
    || config.valueType !== 'instantaneous' || !config.temporalOperators.includes(temporalOperator))) return null

  const scope = buildAggregationChunkScope({...options, includeLegacyPreleveurFallback: true})
  const metricCodes = Prisma.join(getCompatibleMetricTypeCodes(metricTypeCode))
  const cumulative = config.valueType === 'cumulative'
  const flow = !cumulative && spatialOperator === 'sum'
  const buckets = Prisma.raw(periodBucketsSql(aggregationFrequency, temporalOperator, flow))
  const buildQuery = mixed => Prisma.sql`
    WITH ${scope.ctes === Prisma.empty ? Prisma.empty : Prisma.sql`${scope.ctes},`}
    scoped_chunks AS MATERIALIZED (
      SELECT c.id AS "chunkId", c."pointPrelevementId" AS "pointId", c."calculationStrategy", c.metadata->>'valueType' AS value_type,
        COALESCE(c.metadata->'nativeTemporal' = 'true'::jsonb, false) AS native,
        CASE WHEN s.valid AND s."formatVersion" = ${CHUNK_VALUE_SUMMARY_VERSION} THEN s.daily END AS daily
      FROM "Chunk" c JOIN "Source" source ON source.id = c."sourceId"
      LEFT JOIN "PointPrelevement" point ON point.id = c."pointPrelevementId"
      LEFT JOIN "ChunkValueSummary" s ON s."chunkId" = c.id
      WHERE ${scope.where}
        AND CASE WHEN s.valid AND s."formatVersion" = ${CHUNK_VALUE_SUMMARY_VERSION} THEN
          EXISTS (SELECT 1 FROM jsonb_to_recordset(s.groups) AS g("metricTypeCode" text)
            WHERE g."metricTypeCode" IN (${metricCodes}))
          ELSE ${mixed ? Prisma.sql`EXISTS (SELECT 1 FROM "ChunkValue" cv
            WHERE cv."chunkId" = c.id AND cv."metricTypeCode" IN (${metricCodes}))` : Prisma.sql`true`}
        END
    ),
    flow_types AS (
      SELECT bool_or(native AND value_type = 'instantaneous') AND bool_or(native AND value_type IN ('maximum', 'minimum'))
        ${mixed ? Prisma.sql`AND bool_and(native AND value_type IS NOT NULL AND value_type IN ('instantaneous', 'maximum', 'minimum'))` : Prisma.empty} AS mixed
      FROM scoped_chunks
    ),
    candidates AS MATERIALIZED (
      ${mixed ? mixedFlowCandidates(metricCodes, temporalOperator) : Prisma.sql`SELECT * FROM scoped_chunks`}
    ),
    eligibility AS (
      SELECT NOT EXISTS (
        SELECT 1 FROM candidates
        WHERE ("calculationStrategy" = 'GENERIC'
          AND daily->'version' = '1'::jsonb AND daily->'native' = to_jsonb(native)
          AND daily->>'metric' IN (${metricCodes}) AND jsonb_typeof(daily->'days') = 'array'
          ${cumulative ? Prisma.sql`AND NOT native` : Prisma.empty}
        ) IS NOT TRUE
      ) AS ok
    ),
    observations AS MATERIALIZED (
      SELECT c."chunkId", c."pointId", c.native, c.value_type, d.*
      FROM candidates c CROSS JOIN LATERAL jsonb_to_recordset(c.daily->'days') AS d(
        day date, n bigint, total numeric, lo numeric, hi numeric, duplicate boolean)
      WHERE (SELECT ok FROM eligibility)
        ${startDate ? Prisma.sql`AND d.day >= ${startDate}::date` : Prisma.empty}
        ${endDate ? Prisma.sql`AND d.day <= ${endDate}::date` : Prisma.empty}
    ),
    selected_chunks AS (SELECT DISTINCT "chunkId" FROM observations),
    days AS (SELECT "chunkId", day AS bucket_date, n, total, lo, hi FROM observations),
    buckets AS (${buckets})
    SELECT (SELECT ok FROM eligibility) AS ok, ${flow ? Prisma.sql`(SELECT mixed FROM flow_types)` : Prisma.sql`false`} AS mixed,
      (SELECT count(*)::int FROM selected_chunks) AS "seriesCount",
      ${unverifiedDeclarationsSql} AS "hasUnverifiedDeclarations",
      ${spatialOperator === 'sum' ? Prisma.sql`false` : Prisma.sql`EXISTS (SELECT 1 FROM observations GROUP BY "pointId", day HAVING bool_or(duplicate) OR count(*) > 1)`} AS overlap,
      EXISTS (SELECT 1 FROM observations WHERE native) AS native,
      (SELECT bool_and(native) FROM candidates) AS "nativeOnly",
      (SELECT array_agg(DISTINCT COALESCE(NULLIF(daily->>'unit', ''), ${config.unit}::text)) FROM candidates) AS units,
      (SELECT array_agg(DISTINCT value_type) FROM observations WHERE native AND value_type <> '') AS types,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('date', date, 'value', value) ORDER BY date) FROM buckets), '[]'::jsonb) AS values`
  const read = query => multiple ? queryChartWithoutJit(client, query) : client.$queryRaw(query)
  let [result] = await read(buildQuery(false))
  // Only retry for a mixture of raw flows and extrema. Re-read the complete
  // authorized scope in the second snapshot, including the compatibility check.
  if (flow && result.mixed) {
    const [mixed] = await queryChartWithoutJit(client, buildQuery(true))
    if (!mixed.mixed) return null
    result = mixed
  }

  // An overlap needs the observation timestamps (and index tie breakers).
  // Keep the original errors for conflicting units or measurement types.
  if (!result.ok || result.overlap || (multiple && result.units?.length > 1)
    || (result.native && (result.units.length !== 1 || (!result.mixed && result.types?.length > 1)))) return null
  return {
    seriesCount: result.seriesCount,
    exactVolumesEstimated: false,
    hasUnverifiedDeclarations: result.hasUnverifiedDeclarations,
    nativePolicy: result.native ? {
      unit: result.units[0], frequency: aggregationFrequency, valueType: result.types?.length > 1 ? 'instantaneous' : result.types?.[0],
      nativeOnly: result.nativeOnly, timezone: 'Indian/Reunion'
    } : null,
    values: result.values.map(normalizeSqlValue).filter(Boolean)
  }
}

export async function getAggregatedValuesFromSql({
  aggregationFrequency,
  chunkIds,
  endDate,
  metricTypeCode,
  spatialOperator,
  startDate,
  temporalOperator,
  client = prisma
}) {
  if (chunkIds.length === 0) {
    return []
  }

  const isIndexMetric = isIndexMetricTypeCode(metricTypeCode)
  const isCumulativeMetric = parametersConfig[metricTypeCode]?.valueType === 'cumulative'
  if (isCumulativeMetric && spatialOperator === 'sum' && temporalOperator === 'sum') {
    return getCumulativeBucketValues({aggregationFrequency, chunkIds, endDate, metricTypeCode, startDate, client})
  }
  const flow = spatialOperator === 'sum' && !isCumulativeMetric
  const rawValuesTable = isIndexMetric
    ? 'deduplicated_index_values'
    : (isCumulativeMetric ? 'distributed_cumulative_values' : 'raw_values')
  const buckets = periodBucketsSql(aggregationFrequency, temporalOperator, flow)
  const params = [chunkIds, getCompatibleMetricTypeCodes(metricTypeCode)]
  const dateFilter = buildDateFilter(
    {startDate, endDate},
    params,
    {overlap: isCumulativeMetric}
  )
  const bucketDateFilter = isCumulativeMetric
    ? buildBucketDateFilter({startDate, endDate}, params)
    : ''

  const calendarWindow = getCalendarWindowSql({startDate, endDate}, params)
  const dailyStart = getCumulativeCalendarExpression('periodStart')
  const dailyEnd = getCumulativeCalendarExpression('periodEnd')

  const sql = `
    WITH raw_values AS (
      SELECT
        cv.id, cv."chunkId",
        c."pointPrelevementId" AS "pointId",
        c."preleveurUserId",
        c."exploitationId",
        c."compteurId",
        (CASE WHEN c.metadata->>'nativeTemporal' = 'true'
          THEN cv."periodStart" AT TIME ZONE 'UTC' AT TIME ZONE 'Indian/Reunion'
          ELSE cv."periodEnd" END)::date AS bucket_date,
        cv."periodStart",
        cv."periodEnd",
        (c."calculationStrategy" = 'METER' AND cv.frequency = 'irregular') AS exact_meter,
        COALESCE(c.metadata->>'nativeTemporal' = 'true', false) AS native_temporal,
        cv.value,
        cv."createdAt"
      FROM "ChunkValue" cv
      JOIN "Chunk" c ON c.id = cv."chunkId"
      JOIN "Source" publication_source ON publication_source.id = c."sourceId"
      WHERE publication_source.status = 'COMPLETED' AND c."instructionStatus" <> 'REJECTED'
        AND cv."chunkId" = ANY($1::uuid[])
        AND cv."metricTypeCode" = ANY($2::text[])
        ${dateFilter}
    ),
    deduplicated_index_values AS (
      SELECT id, "pointId", bucket_date, value, "createdAt"
      FROM (
        SELECT
          raw_values.*,
          row_number() OVER (
            PARTITION BY bucket_date, "pointId", "preleveurUserId", "exploitationId", "compteurId",
              CASE WHEN native_temporal THEN "periodStart" END
            ORDER BY "createdAt" DESC NULLS LAST, id DESC
          ) AS rank
        FROM raw_values
      ) ranked_values
      WHERE rank = 1
    ),
    distributed_cumulative_values AS (
      SELECT
        raw_values.id,
        raw_values."pointId",
        buckets.bucket_date::date AS bucket_date,
        raw_values.value
          * extract(epoch FROM (
            least(raw_values."periodEnd", bounds.bucket_end)
            - greatest(raw_values."periodStart", bounds.bucket_start)
          ))
          / nullif(extract(epoch FROM (
            raw_values."periodEnd" - raw_values."periodStart"
          )), 0) AS value,
        raw_values."createdAt"
      FROM raw_values
      CROSS JOIN LATERAL generate_series(
        date_trunc('day', ${calendarWindow.start ? `greatest(${dailyStart}, ${calendarWindow.start})` : dailyStart}),
        date_trunc('day', (${calendarWindow.end ? `least(${dailyEnd}, ${calendarWindow.end})` : dailyEnd}) - interval '1 millisecond'),
        interval '1 day'
      ) AS buckets(bucket_date)
      CROSS JOIN LATERAL (
        SELECT CASE WHEN raw_values.exact_meter
          THEN (buckets.bucket_date AT TIME ZONE 'Europe/Paris') AT TIME ZONE 'UTC'
          ELSE buckets.bucket_date END AS bucket_start,
          CASE WHEN raw_values.exact_meter
          THEN ((buckets.bucket_date + interval '1 day') AT TIME ZONE 'Europe/Paris') AT TIME ZONE 'UTC'
          ELSE buckets.bucket_date + interval '1 day' END AS bucket_end
      ) bounds
      WHERE NOT raw_values.native_temporal AND raw_values."periodEnd" > raw_values."periodStart"
      ${bucketDateFilter}
      UNION ALL
      SELECT id, "pointId", ("periodStart" AT TIME ZONE 'UTC' AT TIME ZONE 'Indian/Reunion')::date, value, "createdAt"
      FROM raw_values WHERE native_temporal
    ),
    days AS (
      SELECT bucket_date${flow ? ', "chunkId"' : ''}, count(*) AS n, sum(value) AS total, min(value) AS lo, max(value) AS hi
      FROM ${rawValuesTable}
      GROUP BY bucket_date${flow ? ', "chunkId"' : ''}
    )
    ${buckets}
    ORDER BY date
  `

  const rows = await client.$queryRawUnsafe(sql, ...params)
  return rows.map(normalizeSqlValue).filter(Boolean)
}

export function buildAggregationMetadata({
  metricTypeCode,
  pointFlowType,
  unit,
  spatialOperator,
  temporalOperator,
  aggregationFrequency,
  pointIdsStr,
  preleveurId,
  collecteurId,
  sourceId,
  resolvedPoints,
  notFound,
  startDate,
  endDate,
  exactVolumesEstimated = false,
  view
}) {
  const isCumulativeMetric = parametersConfig[metricTypeCode]?.valueType === 'cumulative'
  const metadata = {
    metricTypeCode,
    pointFlowType: pointFlowType ?? null,
    unit,
    spatialOperator,
    temporalOperator,
    frequency: aggregationFrequency,
    distribution: {
      applied: isCumulativeMetric,
      method: 'uniform-over-period',
      purpose: 'display'
    },
    ...(exactVolumesEstimated ? {exactVolumesEstimated: true} : {}),
    startDate: startDate || null,
    endDate: endDate || null,
    ...(sourceId ? {sourceId} : {}),
    ...(preleveurId ? {preleveurId} : {}),
    ...(collecteurId ? {collecteurId} : {})
  }

  if (pointIdsStr && notFound.length > 0) {
    metadata.pointsNotFound = notFound
  }

  if (view !== 'chart') {
    metadata.points = resolvedPoints.map(rp => ({
      id: rp.id,
      name: rp.point.name
    }))
  }

  return metadata
}

function buildExactMeterPeriodsWhere({chunkIds, metricTypeCode, startDate, endDate, user, pointIds, preleveurId, collecteurId}) {
  return {
    chunkId: {in: chunkIds},
    metricTypeCode: {in: getCompatibleMetricTypeCodes(metricTypeCode)},
    valueKind: 'COMPUTED',
    chunk: {
      calculationStrategy: 'METER',
      AND: getMeterSeriesChunkScope({user, pointIds, preleveurId, collecteurId}),
      instructionStatus: {in: NON_REJECTED_CHUNK_INSTRUCTION_STATUSES},
      source: {status: 'COMPLETED'}
    },
    ...(startDate ? {periodEnd: {gt: meterBusinessDateBoundary(startDate)}} : {}),
    ...(endDate ? {periodStart: {lt: meterBusinessDateBoundary(endDate, true)}} : {})
  }
}

export async function hasExactMeterPeriods(options, {client = prisma} = {}) {
  if (options.chunkIds.length === 0 || parametersConfig[options.metricTypeCode]?.valueType !== 'cumulative') return false
  // Keep the IN filter below Prisma's parameter limit, leaving room for the
  // permission filters. Its automatic batching is unsafe for findFirst/take.
  const batchSize = 10000
  for (let offset = 0; offset < options.chunkIds.length; offset += batchSize) {
    // eslint-disable-next-line no-await-in-loop -- Stop on the first match and avoid flooding the database pool.
    const values = await client.chunkValue.findMany({
      where: buildExactMeterPeriodsWhere({...options, chunkIds: options.chunkIds.slice(offset, offset + batchSize)}),
      select: {id: true},
      take: 1
    })
    if (values.length > 0) return true
  }
  return false
}

export async function getExactMeterPeriods({chunkIds, metricTypeCode, startDate, endDate, user, pointIds, preleveurId, collecteurId, client = prisma}) {
  if (chunkIds.length === 0 || parametersConfig[metricTypeCode]?.valueType !== 'cumulative') {
    return []
  }

  const values = await client.chunkValue.findMany({
    where: buildExactMeterPeriodsWhere({chunkIds, metricTypeCode, startDate, endDate, user, pointIds, preleveurId, collecteurId}),
    select: {
      id: true, periodStart: true, periodEnd: true, value: true, unit: true,
      chunk: {select: {pointPrelevementId: true, compteurId: true}}
    },
    orderBy: [{periodStart: 'asc'}, {id: 'asc'}]
  })
  return values.map(value => ({
    chunkValueId: value.id,
    pointPrelevementId: value.chunk.pointPrelevementId,
    compteurId: value.chunk.compteurId,
    periodStart: value.periodStart,
    periodEnd: value.periodEnd,
    value: value.value.toString(),
    unit: value.unit,
    calculationStrategy: 'METER'
  }))
}

/**
 * Résout points & séries
 */
async function resolvePointsAndSeries({
  sourceId,
  exploitationId,
  pointIdsStr,
  preleveurId,
  collecteurId,
  metricTypeCode,
  pointFlowType,
  startDate,
  endDate,
  user,
  permittedZoneIds,
  chart,
  skipSeries = false
}) {
  const {resolvedPoints: allResolvedPoints, notFound} = await withRequestPerformancePhase('aggregation_resolve', () => resolvePointsForAggregation({
    pointIdsStr,
    preleveurId,
    collecteurId,
    sourceId
  }))
  const resolvedPoints = await withRequestPerformancePhase('aggregation_scope', () => scopeResolvedPointsForAggregation({
    user,
    resolvedPoints: allResolvedPoints,
    permittedZoneIds,
    pointIdsStr,
    preleveurId,
    collecteurId,
    sourceId
  }))

  const pointIds = resolvedPoints.map(rp => rp.id)
  const dailyAggregation = chart && pointIds.length > 0
    ? await withRequestPerformancePhase('aggregation_daily_values', () => getDailyChartAggregation({
      pointIds, sourceId, exploitationId, preleveurId, collecteurId, user,
      metricTypeCode, pointFlowType, startDate, endDate, ...chart
    })) : null
  if (resolvedPoints.length === 0 || skipSeries || dailyAggregation) {
    return {resolvedPoints, notFound, chunkIds: [], seriesCount: 0, dailyAggregation}
  }

  const seriesScope = await withRequestPerformancePhase('aggregation_series_scope', () => getAggregationSeriesScope({
    sourceId,
    exploitationId,
    pointIds,
    preleveurId,
    collecteurId,
    user,
    parameter: metricTypeCode,
    flowType: pointFlowType,
    startDate,
    endDate,
    includeOverlappingPeriods: true
  }))

  return {resolvedPoints, notFound, ...seriesScope}
}

// Native declarations retain their measurement period. A monthly value cannot
// become 31 artificial daily measurements, nor be silently cut by a date filter.
const NATIVE_CALENDAR_FREQUENCIES = [
  ['1 day', 'day'], ['1 week', 'week'], ['1 month', 'month'], ['1 quarter', 'quarter'], ['1 year', 'year']
]

export function resolveNativeAggregationFrequency(requested, groups, cumulative) {
  if (!cumulative) return requested
  const frequencies = ['15 minutes', '1 hour', '6 hours', '1 day', '1 week', '1 month', '1 quarter', '1 year']
  // Cumulative chart buckets are calendar days or coarser. Do not advertise a
  // sub-daily bucket merely because an irregular interval fits within a day.
  let rank = Math.max(frequencies.indexOf(DAILY_FREQUENCY), frequencies.indexOf(requested))
  for (const group of groups) rank = Math.max(rank, frequencies.indexOf(group.frequency))
  const frequency = frequencies.slice(rank).find(candidate => groups.every(group =>
    group.containedFrequencies?.includes(candidate)))
  if (!frequency) {
    throw createHttpError(400, 'Les périodes de ces cumuls importés ne peuvent pas être regroupées sans les découper. Consultez les valeurs originales dans la déclaration ou exportez-les avec leurs périodes exactes.')
  }
  return frequency
}

function nativeContainedFrequenciesSql() {
  // Compare the first and last covered instants, not only a frequency label.
  // An irregular period can cross a day, a month or even a calendar year.
  const start = Prisma.sql`"periodStart" AT TIME ZONE 'UTC' AT TIME ZONE 'Indian/Reunion'`
  const end = Prisma.sql`GREATEST("periodStart", "periodEnd" - interval '1 millisecond') AT TIME ZONE 'UTC' AT TIME ZONE 'Indian/Reunion'`
  return Prisma.sql`array_remove(ARRAY[${Prisma.join(NATIVE_CALENDAR_FREQUENCIES.map(([frequency, unit]) => Prisma.sql`
    CASE WHEN bool_and(date_trunc(${unit}, ${start}) = date_trunc(${unit}, ${end}))
      THEN ${frequency}::text ELSE NULL END
  `))}], NULL) AS "containedFrequencies"`
}

export async function getNativeAggregationPolicy({client = prisma, ...options}) {
  if (!options.pointIds?.length) return null
  const cumulative = parametersConfig[options.metricTypeCode]?.valueType === 'cumulative'
  const scope = buildAggregationChunkScope({...options, includeLegacyPreleveurFallback: true})
  const metricCodes = Prisma.join(getCompatibleMetricTypeCodes(options.metricTypeCode))
  const start = options.startDate ? nativeBusinessDateBoundary(options.startDate) : null
  const end = options.endDate ? nativeBusinessDateBoundary(options.endDate, true) : null
  const nativeWindow = Prisma.sql`
    ${start ? Prisma.sql`AND (cv."periodEnd" > ${start} OR (cv."periodStart" = cv."periodEnd" AND cv."periodStart" >= ${start}))` : Prisma.empty}
    ${end ? Prisma.sql`AND cv."periodStart" < ${end}` : Prisma.empty}`
  const prefix = Prisma.sql`WITH ${scope.ctes === Prisma.empty ? Prisma.empty : Prisma.sql`${scope.ctes},`}
    native_values AS (
      SELECT cv.unit, cv.frequency, c.metadata->>'valueType' AS "valueType", cv."periodStart", cv."periodEnd"
      ${scopedAggregationValues({scope, pointIds: options.pointIds, metricCodes, values: nativeWindow,
        chunks: Prisma.sql`AND c.metadata->>'nativeTemporal' = 'true'`})}
    )`
  const groups = await client.$queryRaw(Prisma.sql`${prefix}
    SELECT unit, frequency, "valueType", bool_or(
      ${start ? Prisma.sql`"periodStart" < ${start}` : Prisma.sql`false`}
      OR ${end ? Prisma.sql`"periodEnd" > ${end}` : Prisma.sql`false`}
    ) AS partial ${cumulative ? Prisma.sql`, ${nativeContainedFrequenciesSql()}` : Prisma.empty}
    FROM native_values GROUP BY 1, 2, 3`)
  if (!groups.length) return null
  const prorateNativeDays = cumulative && options.declarantChart
    && NATIVE_CALENDAR_FREQUENCIES.some(([frequency]) => frequency === options.aggregationFrequency)
    && groups.some(group => group.partial || !group.containedFrequencies?.includes(options.aggregationFrequency))
  if (cumulative && !prorateNativeDays && groups.some(group => group.partial)) {
    throw createHttpError(400, 'La période choisie coupe une mesure importée. Élargissez les dates pour couvrir sa période complète ; les valeurs originales restent consultables dans la déclaration.')
  }
  const unitGroups = await client.$queryRaw(Prisma.sql`
    WITH ${scope.ctes === Prisma.empty ? Prisma.empty : Prisma.sql`${scope.ctes},`}
    scoped_units AS (
      SELECT DISTINCT cv.unit, COALESCE(c.metadata->>'nativeTemporal' = 'true', false) AS native
      ${scopedAggregationValues({scope, pointIds: options.pointIds, metricCodes})}
    ) SELECT * FROM scoped_units`)
  const units = [...new Set(unitGroups.map(group => group.unit || parametersConfig[options.metricTypeCode]?.unit))]
  if (units.length > 1) throw createHttpError(400, 'Les séries sélectionnées utilisent des unités différentes. Consultez chaque déclaration séparément pour conserver les unités originales.')
  const types = [...new Set(groups.map(group => group.valueType).filter(Boolean))]
  if (types.length > 1) throw createHttpError(400, 'Les séries sélectionnées décrivent des mesures de nature différente. Consultez chaque déclaration séparément.')
  return {
    unit: units[0], frequency: prorateNativeDays
      ? options.aggregationFrequency : resolveNativeAggregationFrequency(options.aggregationFrequency, groups, cumulative),
    ...(prorateNativeDays ? {prorateNativeDays: true} : {}),
    valueType: types[0], nativeOnly: unitGroups.every(group => group.native), timezone: 'Indian/Reunion'
  }
}

export async function getAggregatedSeriesHandler(req, res) {
  const validated = validateQueryParams(req.query)

  const {
    pointIds: pointIdsStr,
    preleveurId,
    collecteurId,
    sourceId,
    metricTypeCode,
    pointFlowType,
    startDate: startDateStr,
    endDate: endDateStr,
    aggregationFrequency: requestedAggregationFrequency,
    view
  } = validated
  let aggregationFrequency = requestedAggregationFrequency

  const startDate = validateDate(startDateStr, 'startDate')
  const endDate = validateDate(endDateStr, 'endDate')

  if (startDate && endDate && startDate > endDate) {
    throw createHttpError(400, 'Le paramètre startDate doit être antérieur ou égal à endDate')
  }

  if (validated.meterId) {
    if (req.user?.role !== 'ADMIN' || req.serviceAccount) {
      throw createHttpError(403, 'Les index physiques partagés sont réservés aux administrateurs.')
    }
    const {resolvedPoints, notFound} = await resolvePointsForAggregation({pointIdsStr, preleveurId, collecteurId})
    const result = await getMeterReadingSeries({
      exploitationId: validated.exploitationId,
      user: req.user, pointIds: resolvedPoints.map(point => point.id), preleveurId, collecteurId,
      pointFlowType, meterId: validated.meterId, startDate, endDate, cursor: validated.cursor, limit: validated.limit
    })
    return res.send({
      metadata: {
        ...buildAggregationMetadata({metricTypeCode, pointFlowType, unit: 'm³', spatialOperator: null,
          temporalOperator: 'raw', aggregationFrequency: 'instantaneous', pointIdsStr, preleveurId, collecteurId,
          resolvedPoints, notFound, startDate, endDate, view}),
        readingSeries: true, scope: 'PHYSICAL_METER', meterId: result.meter.id,
        meter: result.meter, valueType: 'instantaneous', precision: 4, timezone: 'Europe/Paris',
        warning: METER_READING_SERIES_WARNING, seriesCount: 1, valuesCount: result.valuesCount,
        minDate: result.minDate, maxDate: result.maxDate
      },
      values: result.values, nextCursor: result.nextCursor
    })
  }

  const spatialOperator = validated.spatialOperator || getDefaultOperator(metricTypeCode, 'spatial')
  const temporalOperator = validated.temporalOperator || getDefaultOperator(metricTypeCode, 'temporal')

  // Validate temporal operator always
  try {
    validateOperatorForParameter(metricTypeCode, temporalOperator, 'temporal')
  } catch (error) {
    Sentry.captureException(error)
    throw createHttpError(400, error.message)
  }

  const parameterConfig = parametersConfig[metricTypeCode]
  if (!parameterConfig) {
    throw createHttpError(400, `MetricType "${metricTypeCode}" inconnu`)
  }

  const useAuthorizedAggregation = view === 'chart' && parameterConfig.valueType === 'cumulative'
    && spatialOperator === 'sum' && temporalOperator === 'sum'
  const {resolvedPoints, notFound, chunkIds, seriesCount: resolvedSeriesCount, dailyAggregation} = await resolvePointsAndSeries({
    sourceId,
    exploitationId: validated.exploitationId,
    pointIdsStr,
    preleveurId,
    collecteurId,
    metricTypeCode,
    pointFlowType,
    startDate,
    endDate,
    user: req.user,
    permittedZoneIds: req.permittedZoneIds,
    chart: view === 'chart' ? {aggregationFrequency, spatialOperator, temporalOperator} : null,
    skipSeries: useAuthorizedAggregation
  })
  const nativePolicy = dailyAggregation ? dailyAggregation.nativePolicy
    : await withRequestPerformancePhase('aggregation_native_policy', () => getNativeAggregationPolicy({
      pointIds: resolvedPoints.map(point => point.id), sourceId, exploitationId: validated.exploitationId,
      preleveurId, collecteurId, user: req.user, metricTypeCode, pointFlowType, startDate, endDate, aggregationFrequency,
      declarantChart: useAuthorizedAggregation && Boolean(preleveurId || collecteurId)
    }))
  if (nativePolicy) aggregationFrequency = nativePolicy.frequency
  const authorizedAggregation = dailyAggregation ?? (useAuthorizedAggregation && resolvedPoints.length > 0
    ? await withRequestPerformancePhase('aggregation_authorized_values', () => getAuthorizedCumulativeAggregation({
      pointIds: resolvedPoints.map(point => point.id), sourceId, exploitationId: validated.exploitationId,
      preleveurId, collecteurId, user: req.user, metricTypeCode, pointFlowType, startDate, endDate, aggregationFrequency,
      prorateNativeDays: nativePolicy?.prorateNativeDays
    })) : null)
  const seriesCount = authorizedAggregation?.seriesCount ?? resolvedSeriesCount

  // No series => empty
  if (seriesCount === 0) {
    return res.send({
      metadata: buildAggregationMetadata({
        metricTypeCode,
        pointFlowType,
        unit: parameterConfig.unit,
        spatialOperator,
        temporalOperator,
        aggregationFrequency,
        pointIdsStr,
        preleveurId,
        collecteurId,
        sourceId,
        resolvedPoints,
        notFound,
        startDate,
        endDate,
        view
      }),
      values: []
    })
  }

  // Validate spatial operator when supported
  if (validated.spatialOperator && parameterConfig.spatialOperators.length === 0) {
    throw createHttpError(
      400,
      `Le metricTypeCode "${metricTypeCode}" ne supporte pas l'agrégation spatiale.`
    )
  }

  if (parameterConfig.spatialOperators.length > 0) {
    try {
      validateOperatorForParameter(metricTypeCode, spatialOperator, 'spatial')
    } catch (error) {
      Sentry.captureException(error)
      throw createHttpError(400, error.message)
    }
  }

  const canResolveIndexOverlap = isIndexMetricTypeCode(metricTypeCode)
  const shouldRejectOverlaps = spatialOperator !== 'sum' && !canResolveIndexOverlap

  // Overlap rule: if duplicates exist and spatial op is not sum => reject
  if (shouldRejectOverlaps && !dailyAggregation && await hasTemporalOverlap({
    chunkIds,
    metricTypeCode,
    startDate,
    endDate
  })) {
    throw createHttpError(
      400,
      'Agrégation spatiale impossible: des doublons existent sur les mêmes dates pour au moins un point. '
      + 'Utilisez spatialOperator=sum ou réduisez le scope (source/points/date).'
    )
  }

  const aggregatedValues = authorizedAggregation?.values ?? await withRequestPerformancePhase('aggregation_values', () => getAggregatedValuesFromSql({
    aggregationFrequency,
    chunkIds,
    endDate,
    metricTypeCode,
    spatialOperator: parameterConfig.spatialOperators.length > 0 ? spatialOperator : null,
    startDate,
    temporalOperator
  }))

  const exactPeriodScope = {chunkIds, metricTypeCode, startDate, endDate,
    user: req.user, pointIds: resolvedPoints.map(point => point.id), preleveurId, collecteurId}
  const exactPeriods = view === 'chart' ? [] : await withRequestPerformancePhase('aggregation_exact_periods', () => getExactMeterPeriods(exactPeriodScope))
  const exactVolumesEstimated = authorizedAggregation?.exactVolumesEstimated ?? (view === 'chart'
    ? await withRequestPerformancePhase('aggregation_exact_exists', () => hasExactMeterPeriods(exactPeriodScope))
    : exactPeriods.length > 0)

  const internal = ['ADMIN', 'INSTRUCTOR'].includes(req.user?.role)
  const unverified = internal && (authorizedAggregation?.hasUnverifiedDeclarations ?? await hasUnverifiedDeclarations(chunkIds))
  const minDate = aggregatedValues.length > 0 ? aggregatedValues[0].date : null
  const maxDate = aggregatedValues.length > 0 ? aggregatedValues.at(-1).date : null

  const metadata = buildAggregationMetadata({
    metricTypeCode,
    pointFlowType,
    unit: parameterConfig.unit,
    spatialOperator,
    temporalOperator,
    aggregationFrequency,
    pointIdsStr,
    preleveurId,
    collecteurId,
    sourceId,
    resolvedPoints,
    notFound,
    startDate,
    endDate,
    exactVolumesEstimated,
    view
  })

  res.send({
    metadata: {
      ...metadata,
      ...(unverified ? {hasUnverifiedDeclarations: true} : {}),
      ...(nativePolicy ? {
        unit: nativePolicy.unit, timezone: nativePolicy.timezone, valueType: nativePolicy.valueType,
        nativeTemporal: true, precision: 15,
        requestedFrequency: requestedAggregationFrequency,
        distribution: nativePolicy.prorateNativeDays
          ? {applied: true, method: 'uniform-over-period', purpose: 'display'}
          : {applied: parameterConfig.valueType === 'cumulative' && !nativePolicy.nativeOnly, method: 'preserve-native-periods', purpose: 'display'},
        ...(aggregationFrequency !== requestedAggregationFrequency ? {warning: 'La résolution respecte la période des mesures importées ; aucun volume journalier n’a été inventé.'} : {})
      } : {}),
      minDate,
      maxDate,
      seriesCount,
      valuesCount: aggregatedValues.length
    },
    values: aggregatedValues,
    ...(exactPeriods.length > 0 ? {exactPeriods} : {})
  })
}

export {ALL_FREQUENCIES, DAILY_FREQUENCY} from '../parameters-config.js'
