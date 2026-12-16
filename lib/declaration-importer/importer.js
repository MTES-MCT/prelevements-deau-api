import {ingestNativeDeclaration, NATIVE_DECLARATION_TYPES} from './native.js'
/* eslint-disable no-await-in-loop */
import {createLogger} from '../util/logger.js'
import {prisma} from '../../db/prisma.js'
import * as Sentry from '@sentry/node'
import moment from 'moment'
import {randomUUID} from 'node:crypto'
import createHttpError from 'http-errors'
import {computeGlobalPointMatchingStatus} from '../handlers/chunks.js'
import {
  METRIC_TYPE_CODES,
  inferFlowTypeFromLegacyMetricTypeCode,
  normalizeMetricTypeCode
} from '../constants/metric-type-codes.js'
import {POINT_FLOW_TYPES, normalizePointFlowType} from '../constants/point-flow-types.js'
import {resolveTemporalPeriod} from '../util/temporal-discretization.js'
import {
  applyConflictPolicyForIncomingChunkValues,
  refreshReplacedSourcesAfterConflict,
  normalizeConflictPolicy,
  CHUNK_VALUE_CONFLICT_POLICIES
} from '../services/chunk-value-conflicts.js'
import {refreshChunkValueSummaries} from '../services/chunk-value-summaries.js'
import {buildChunkActorData} from '../services/chunk-actors.js'
import {POINT_ASSOCIATION_ORIGINS} from '../services/chunk-point-associations.js'
import {refreshMostRecentAvailableDateForDeclarantPoints} from '../services/declaration-side-effects.js'
import {getFallbackChunkWaterUse, getWaterUseRootId, resolveWaterUseInput} from '../services/sandre-water-uses.js'
import {syncDeclarantZonesFromPoint} from '../services/zone-permissions.js'
import {
  getDeclarantUserIdsForSourceActivity,
  refreshDeclarantsLastDeclarationAt,
  refreshSourceDeclarantsLastDeclarationAt
} from '../models/declarant.js'
import {addExploitationSecondaryUsage} from '../models/exploitation.js'
import {
  assertDeclarationActive,
  DECLARATION_REPROCESSING_TRANSACTION_OPTIONS,
  lockActiveDeclaration,
  markDeclarationIngestionProcessingFailed,
  markDeclarationProcessingCompleted
} from '../services/declaration-processing.js'
import {
  exploitationOverlapsPeriodWhere,
  findUniqueExploitationForPeriod,
  normalizeCountingCode,
  selectUniqueExploitation
} from '../services/exploitation-periods.js'

const PLACEHOLDER_WATER_USE_CODES = new Set(['0', '1'])

function getObjectMetadata(metadata) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return {}
  }

  return metadata
}

function getErrorMessage(error) {
  return error?.message || String(error)
}

function withClientTransaction(client, callback, options) {
  return typeof client.$transaction === 'function'
    ? client.$transaction(callback, options)
    : callback(client)
}

function getDeclarationSourceMetadata({declaration, existingMetadata, extraMetadata = {}}) {
  const metadata = {...getObjectMetadata(existingMetadata)}
  delete metadata.parsingErrors
  delete metadata.processingError
  delete metadata.processingFailedAt

  return {
    ...metadata,
    declarationType: declaration.type,
    fileCount: declaration.files.length,
    ...extraMetadata
  }
}

function normalizeDeclaredPointName(value) {
  return String(value ?? '')
    .trim()
    .replaceAll(/\s+/g, ' ')
}

function normalizePointNameForMatching(value) {
  return normalizeDeclaredPointName(value)
    .normalize('NFD')
    .replaceAll(/\p{Diacritic}/gu, '')
    .toLocaleLowerCase('fr-FR')
}

function normalizeExternalDeclarantSiret(value) {
  const normalized = String(value ?? '').replaceAll(/\D/g, '')

  return normalized || null
}

function normalizeExternalDeclarantName(value) {
  return normalizePointNameForMatching(value)
    .replaceAll(/[^\p{Letter}\p{Number}]+/gu, ' ')
    .trim()
}

function getExternalDeclarantFromMetadata(metadata) {
  const record = getObjectMetadata(metadata)
  const direct = getObjectMetadata(record.externalDeclarant)
  const nested = getObjectMetadata(getObjectMetadata(record.sourceMetadata).externalDeclarant)
  const externalDeclarant = Object.keys(direct).length > 0 ? direct : nested

  if (Object.keys(externalDeclarant).length === 0) {
    return null
  }

  return {
    sourceId: typeof externalDeclarant.sourceId === 'string' ? externalDeclarant.sourceId.trim() : null,
    name: typeof externalDeclarant.name === 'string' ? externalDeclarant.name.trim() : null,
    siret: normalizeExternalDeclarantSiret(externalDeclarant.siret)
  }
}

function getSeriesExternalDeclarant(series) {
  return getExternalDeclarantFromMetadata(series.metadata)
}

function getExternalDeclarantKey(externalDeclarant) {
  if (!externalDeclarant) {
    return null
  }

  return externalDeclarant.siret || externalDeclarant.sourceId || normalizeExternalDeclarantName(externalDeclarant.name)
}

function getChunkExternalDeclarant(chunk) {
  for (const series of chunk.series) {
    const externalDeclarant = getSeriesExternalDeclarant(series)

    if (externalDeclarant) {
      return externalDeclarant
    }
  }

  return null
}

function getDeclarantLabels(declarant) {
  const user = declarant?.user ?? {}

  return [
    declarant?.socialReason,
    [user.firstName, user.lastName].filter(Boolean).join(' '),
    [user.lastName, user.firstName].filter(Boolean).join(' ')
  ].filter(Boolean)
}

function externalDeclarantNameMatches(declarant, externalDeclarant) {
  const externalName = normalizeExternalDeclarantName(externalDeclarant?.name)
  if (!externalName) {
    return false
  }

  const externalTokens = new Set(externalName.split(' ').filter(token => token.length > 1))

  return getDeclarantLabels(declarant).some(label => {
    const normalizedLabel = normalizeExternalDeclarantName(label)
    if (!normalizedLabel) {
      return false
    }

    if (normalizedLabel === externalName || normalizedLabel.includes(externalName) || externalName.includes(normalizedLabel)) {
      return true
    }

    const labelTokens = new Set(normalizedLabel.split(' ').filter(token => token.length > 1))

    return externalTokens.size > 0 && [...externalTokens].every(token => labelTokens.has(token))
  })
}

function exploitationMatchesExternalDeclarant(exploitation, externalDeclarant) {
  if (!externalDeclarant) {
    return false
  }

  const {declarant} = exploitation
  if (!declarant) {
    return false
  }

  if (externalDeclarant.siret && normalizeExternalDeclarantSiret(declarant.siret) === externalDeclarant.siret) {
    return true
  }

  return externalDeclarantNameMatches(declarant, externalDeclarant)
}

function chooseExploitationCandidate(exploitations, externalDeclarant = null, scope = {}) {
  if (exploitations.length === 0) {
    return null
  }

  if (!externalDeclarant) {
    return selectUniqueExploitation(exploitations, scope)
  }

  const matchingExploitations = exploitations.filter(exploitation =>
    exploitationMatchesExternalDeclarant(exploitation, externalDeclarant)
  )

  if (matchingExploitations.length > 0) {
    return selectUniqueExploitation(matchingExploitations, scope)
  }

  return selectUniqueExploitation(exploitations, scope)
}

function getPointNameMatchStrategy(exploitation, normalizedPointName) {
  const aliases = Array.isArray(exploitation.pointPrelevementNameAliases)
    ? exploitation.pointPrelevementNameAliases
    : []

  if (aliases.some(alias => normalizePointNameForMatching(alias) === normalizedPointName)) {
    return 'DeclarantPointPrelevement.pointPrelevementNameAliases'
  }

  const officialName = normalizePointNameForMatching(exploitation.pointPrelevement?.name)
  if (officialName && officialName === normalizedPointName) {
    return 'PointPrelevement.name + DeclarantPointPrelevement'
  }

  if (officialName && normalizedPointName.length >= 3 && officialName.includes(normalizedPointName)) {
    return 'PointPrelevement.name contains + DeclarantPointPrelevement'
  }

  return null
}

export async function findAccessibleExploitationForPointName({
  client = prisma,
  declarantUserId,
  declarantRole,
  pointPrelevementName,
  externalDeclarant,
  exploitationId,
  countingCode,
  chunkStart,
  chunkEnd
}) {
  const normalizedPointName = normalizePointNameForMatching(pointPrelevementName)
  if (!normalizedPointName) {
    return null
  }

  const accessWhere = declarantRole === 'COLLECTEUR'
    ? {
      OR: [
        {declarantUserId},
        {
          collecteurs: {
            some: {collecteurUserId: declarantUserId}
          }
        }
      ]
    }
    : {declarantUserId}

  const exploitations = await client.declarantPointPrelevement.findMany({
    where: {
      ...accessWhere,
      ...(exploitationId ? {id: exploitationId} : {}),
      ...(countingCode ? {countingCode} : {}),
      ...exploitationOverlapsPeriodWhere(chunkStart, chunkEnd),
      pointPrelevement: {
        deletedAt: null
      }
    },
    select: {
      id: true,
      countingCode: true,
      declarantUserId: true,
      pointPrelevementId: true,
      pointPrelevementNameAliases: true,
      usageId: true,
      usage: true,
      declarant: {
        select: {
          siret: true,
          socialReason: true,
          user: {
            select: {
              firstName: true,
              lastName: true
            }
          }
        }
      },
      pointPrelevement: {
        select: {
          id: true,
          name: true,
          flowType: true
        }
      }
    }
  })

  const matches = []
  for (const exploitation of exploitations) {
    const matchStrategy = getPointNameMatchStrategy(exploitation, normalizedPointName)

    if (matchStrategy) {
      matches.push({exploitation, matchStrategy})
    }
  }

  // Un nom exact ou un alias explicite doit primer sur une correspondance
  // partielle ; cette dernière n'autorise jamais à choisir le premier résultat.
  const exactMatches = matches.filter(match => match.matchStrategy !== 'PointPrelevement.name contains + DeclarantPointPrelevement')
  const candidates = exactMatches.length > 0 ? exactMatches : matches

  const selected = chooseExploitationCandidate(
    candidates.map(match => match.exploitation),
    externalDeclarant,
    {declarantUserId}
  )
  if (!selected) {
    return null
  }

  return {
    exploitation: selected,
    pointPrelevementId: selected.pointPrelevementId,
    matchStrategy: matches.find(match => match.exploitation.id === selected.id)?.matchStrategy
  }
}

async function getDeclarantRole(declarantUserId, client = prisma) {
  const declarant = await client.declarant.findUnique({
    where: {
      userId: declarantUserId
    },
    select: {
      declarantRole: true
    }
  })

  return declarant?.declarantRole ?? null
}

export async function getDirectPointAccess({
  client = prisma,
  declarantUserId,
  pointId,
  exploitationId,
  countingCode,
  chunkStart,
  chunkEnd
}) {
  const linkCount = await client.declarantPointPrelevement.count({
    where: {
      declarantUserId,
      pointPrelevementId: pointId
    }
  })

  const linkOnWindow = await findUniqueExploitationForPeriod({
    client,
    declarantUserId,
    pointPrelevementId: pointId,
    exploitationId,
    countingCode,
    start: chunkStart,
    end: chunkEnd,
    select: {id: true, countingCode: true, declarantUserId: true, usageId: true, usage: true}
  })

  return {
    hasAnyLink: linkCount > 0,
    linkOnWindow,
    matchStrategy: 'PointPrelevement.name'
  }
}

export async function getCollecteurPointAccess({
  client = prisma,
  collecteurUserId,
  pointId,
  externalDeclarant,
  exploitationId,
  countingCode,
  chunkStart,
  chunkEnd
}) {
  const linkCount = await client.declarantCollecteurExploitation.count({
    where: {
      collecteurUserId,
      exploitation: {
        pointPrelevementId: pointId
      }
    }
  })

  const linksOnWindow = await client.declarantCollecteurExploitation.findMany({
    where: {
      collecteurUserId,
      exploitation: {
        pointPrelevementId: pointId,
        ...(exploitationId ? {id: exploitationId} : {}),
        ...(countingCode ? {countingCode} : {}),
        ...exploitationOverlapsPeriodWhere(chunkStart, chunkEnd)
      }
    },
    select: {
      id: true,
      exploitation: {
        select: {
          id: true,
          countingCode: true,
          declarantUserId: true,
          usageId: true,
          usage: true,
          declarant: {
            select: {
              siret: true,
              socialReason: true,
              user: {
                select: {
                  firstName: true,
                  lastName: true
                }
              }
            }
          }
        }
      }
    }
  })
  const selectedExploitation = chooseExploitationCandidate(
    linksOnWindow.map(link => link.exploitation),
    externalDeclarant,
    {pointPrelevementId: pointId}
  )
  const selectedLinkOnWindow = selectedExploitation
    ? linksOnWindow.find(link => link.exploitation.id === selectedExploitation.id) ?? null
    : null

  return {
    hasAnyLink: linkCount > 0,
    linkOnWindow: selectedLinkOnWindow?.exploitation
      ? {
        id: selectedLinkOnWindow.exploitation.id,
        countingCode: selectedLinkOnWindow.exploitation.countingCode,
        declarantUserId: selectedLinkOnWindow.exploitation.declarantUserId,
        usageId: selectedLinkOnWindow.exploitation.usageId,
        usage: selectedLinkOnWindow.exploitation.usage,
        collecteurLinkId: selectedLinkOnWindow.id
      }
      : null,
    matchStrategy: 'PointPrelevement.name + DeclarantCollecteurExploitation'
  }
}

export async function findUniquePointByDeclaredName({client = prisma, pointPrelevementName}) {
  if (!normalizeDeclaredPointName(pointPrelevementName)) return null
  const exact = await client.pointPrelevement.findMany({
    where: {name: pointPrelevementName, deletedAt: null},
    select: {id: true, flowType: true},
    take: 2
  })
  const matches = exact.length > 0 ? exact : await client.pointPrelevement.findMany({
    where: {name: {contains: pointPrelevementName, mode: 'insensitive'}, deletedAt: null},
    select: {id: true, flowType: true},
    take: 2
  })
  if (matches.length > 1) {
    throw createHttpError(409, 'Plusieurs points correspondent au nom déclaré.')
  }
  return matches[0] ?? null
}

export async function resolveDeclarationChunkPoint({
  client = prisma, declarantUserId, declarantRole, pointPrelevementName,
  externalDeclarant, exploitationId, countingCode, chunkStart, chunkEnd
}) {
  const unresolved = {
    pointPrelevementId: null, matchedExploitation: null,
    matchedDeclarantUserId: null, candidatePointFlowType: null
  }
  const scope = {client, exploitationId, countingCode, chunkStart, chunkEnd}
  const diagnostics = {
    pointPrelevementName,
    exploitationId: exploitationId ?? null,
    countingCode: countingCode ?? null,
    window: {from: chunkStart.toISOString(), to: chunkEnd.toISOString()}
  }

  try {
    const accessible = await findAccessibleExploitationForPointName({
      ...scope, declarantUserId, declarantRole, pointPrelevementName, externalDeclarant
    })
    if (accessible) {
      return {
        pointPrelevementId: accessible.pointPrelevementId,
        matchedExploitation: accessible.exploitation,
        matchedDeclarantUserId: accessible.exploitation.declarantUserId,
        candidatePointFlowType: accessible.exploitation.pointPrelevement.flowType,
        parsingInfo: {
          ...diagnostics, case: 1, reason: 'POINT_FOUND_AND_LINK_ACTIVE_ON_WINDOW',
          pointPrelevementId: accessible.pointPrelevementId,
          exploitationId: accessible.exploitation.id, matchStrategy: accessible.matchStrategy
        }
      }
    }

    const point = await findUniquePointByDeclaredName({client, pointPrelevementName})
    if (!point) {
      return {...unresolved, parsingInfo: {...diagnostics, case: 4, reason: 'POINT_NOT_FOUND'}}
    }

    const direct = await getDirectPointAccess({...scope, declarantUserId, pointId: point.id})
    let access = direct
    if (!direct.linkOnWindow && declarantRole === 'COLLECTEUR') {
      const delegated = await getCollecteurPointAccess({
        ...scope, collecteurUserId: declarantUserId, pointId: point.id, externalDeclarant
      })
      if (delegated.linkOnWindow || (!direct.hasAnyLink && delegated.hasAnyLink)) access = delegated
    }

    if (access.linkOnWindow) {
      return {
        pointPrelevementId: point.id,
        matchedExploitation: access.linkOnWindow,
        matchedDeclarantUserId: access.linkOnWindow.declarantUserId,
        candidatePointFlowType: point.flowType,
        parsingInfo: {
          ...diagnostics, case: 1, reason: 'POINT_FOUND_AND_LINK_ACTIVE_ON_WINDOW',
          pointPrelevementId: point.id, exploitationId: access.linkOnWindow.id,
          matchStrategy: access.matchStrategy
        }
      }
    }

    return {
      ...unresolved,
      candidatePointFlowType: point.flowType,
      parsingInfo: {
        ...diagnostics, pointPrelevementId: point.id, declarantUserId,
        case: access.hasAnyLink ? 2 : 3,
        reason: access.hasAnyLink
          ? (countingCode || exploitationId ? 'EXPLOITATION_IDENTITY_NOT_FOUND_ON_WINDOW' : 'POINT_FOUND_BUT_LINK_OUTSIDE_WINDOW')
          : 'POINT_FOUND_BUT_NO_LINK_FOR_DECLARANT',
        matchStrategy: access.matchStrategy
      }
    }
  } catch (error) {
    if (error?.statusCode !== 409) throw error
    // Une ambiguïté conserve les observations à rapprocher. Les autres
    // lignes du fichier restent importables ; aucune identité n'est devinée.
    return {
      ...unresolved,
      parsingInfo: {
        ...diagnostics, case: 6, reason: 'EXPLOITATION_IDENTITY_UNRESOLVED', message: error.message
      }
    }
  }
}

function getSeriesBoundaryTimestamp(value) {
  const date = moment.utc(value, moment.ISO_8601, true)
  return date.isValid() ? date.valueOf() : null
}

function parseChunkBoundary(value) {
  const date = moment.utc(value, moment.ISO_8601, true)
  return date.isValid() ? date : null
}

function minSeriesDate(left, right) {
  const leftTimestamp = getSeriesBoundaryTimestamp(left)
  const rightTimestamp = getSeriesBoundaryTimestamp(right)

  if (leftTimestamp === null) {
    return right
  }

  if (rightTimestamp === null) {
    return left
  }

  return rightTimestamp < leftTimestamp ? right : left
}

function maxSeriesDate(left, right) {
  const leftTimestamp = getSeriesBoundaryTimestamp(left)
  const rightTimestamp = getSeriesBoundaryTimestamp(right)

  if (leftTimestamp === null) {
    return right
  }

  if (rightTimestamp === null) {
    return left
  }

  return rightTimestamp > leftTimestamp ? right : left
}

function getSeriesGroupKey(series) {
  const externalDeclarant = getSeriesExternalDeclarant(series)

  return JSON.stringify({
    pointPrelevement: normalizePointNameForMatching(series.pointPrelevement),
    exploitationId: series.exploitationId ?? null,
    countingCode: series.countingCode ?? null,
    externalDeclarant: getExternalDeclarantKey(externalDeclarant),
    flowType: getSeriesFlowType(series),
    usageId: series.usageId ?? null,
    usage: series.usage ?? null
  })
}

function getSeriesFlowType(series) {
  const explicitFlowType = normalizePointFlowType(
    series.flowType
    ?? series.flow_type
    ?? getObjectMetadata(series.metadata).flowType
    ?? getObjectMetadata(series.metadata).flow_type
  )
  const legacyFlowType = inferFlowTypeFromLegacyMetricTypeCode(series.parameter)

  if (explicitFlowType && legacyFlowType && explicitFlowType !== legacyFlowType) {
    throw new Error(
      `Le type de point ${explicitFlowType} contredit le paramètre historique ${series.parameter}.`
    )
  }

  return explicitFlowType ?? legacyFlowType
}

function normalizeIncomingSeries(series) {
  if (series.exploitationId !== undefined && series.exploitationId !== null
    && (typeof series.exploitationId !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(series.exploitationId))) {
    throw createHttpError(400, 'L’identifiant de l’exploitation doit être un UUID valide.')
  }
  return {
    ...series,
    exploitationId: series.exploitationId ?? undefined,
    countingCode: normalizeCountingCode(series.countingCode) ?? undefined,
    metadata: {
      ...getObjectMetadata(series.metadata),
      ...(series.countingCode !== undefined && {rawCountingCode: series.countingCode})
    },
    parameter: normalizeMetricTypeCode(series.parameter),
    flowType: getSeriesFlowType(series)
  }
}

export function groupSeriesIntoChunks(series) {
  const groupsByKey = new Map()

  for (const rawItem of series) {
    const item = normalizeIncomingSeries(rawItem)
    const key = getSeriesGroupKey(item)
    const existingGroup = groupsByKey.get(key)

    if (!existingGroup) {
      groupsByKey.set(key, {
        pointPrelevement: normalizeDeclaredPointName(item.pointPrelevement),
        exploitationId: item.exploitationId,
        countingCode: item.countingCode,
        flowType: item.flowType,
        metadata: getObjectMetadata(item.metadata),
        usageId: item.usageId,
        usage: item.usage,
        minDate: item.minDate,
        maxDate: item.maxDate,
        series: [item]
      })
      continue
    }

    existingGroup.minDate = minSeriesDate(existingGroup.minDate, item.minDate)
    existingGroup.maxDate = maxSeriesDate(existingGroup.maxDate, item.maxDate)
    existingGroup.metadata = {
      ...getObjectMetadata(existingGroup.metadata),
      ...getObjectMetadata(item.metadata)
    }
    existingGroup.series.push(item)
  }

  return [...groupsByKey.values()]
}

export function shouldUpdateExploitationWaterUse(waterUse, matchedExploitation) {
  if (!waterUse || !matchedExploitation?.id || PLACEHOLDER_WATER_USE_CODES.has(waterUse.code)) {
    return false
  }

  const rootUsageId = getWaterUseRootId(waterUse)

  return Boolean(rootUsageId && matchedExploitation.usageId !== rootUsageId)
}

function computeTotalWaterVolumeForSeries(series, parameterName) {
  let total = 0

  for (const item of series) {
    total += computeTotalWaterVolume(item, parameterName)
  }

  return total
}

function computeTotalWaterVolumeForValueRows(valueRows, parameterName) {
  let total = 0

  for (const valueRow of valueRows) {
    if (valueRow.metricTypeCode !== parameterName) {
      continue
    }

    const value = Number(valueRow.value)
    if (!Number.isNaN(value)) {
      total += value
    }
  }

  return total
}

function buildMetricMetadataForValueRows(series, valueRows) {
  const valueCountByKey = new Map()

  for (const valueRow of valueRows) {
    const key = `${valueRow.metricTypeCode}:${valueRow.unit}:${valueRow.frequency}`
    valueCountByKey.set(key, (valueCountByKey.get(key) ?? 0) + 1)
  }

  return series.map(item => {
    const key = `${item.parameter}:${item.unit}:${item.frequency}`

    return {
      parameter: item.parameter,
      unit: item.unit,
      frequency: item.frequency,
      valueCount: valueCountByKey.get(key) ?? 0,
      metadata: getObjectMetadata(item.metadata)
    }
  })
}

function getValueRowsBounds(valueRows, fallbackStart, fallbackEnd) {
  if (valueRows.length === 0) {
    return {
      minDate: fallbackStart,
      maxDate: fallbackEnd
    }
  }

  let minTime = Number.POSITIVE_INFINITY
  let maxTime = Number.NEGATIVE_INFINITY

  for (const valueRow of valueRows) {
    minTime = Math.min(minTime, valueRow.periodStart.getTime())
    maxTime = Math.max(maxTime, valueRow.periodEnd.getTime())
  }

  return {
    minDate: new Date(minTime),
    maxDate: new Date(maxTime)
  }
}

async function createChunksFromData({
  data, declaration, sourceId, logger, client: rootClient, deferredExploitationUsageIds, deferredReplacedSourceIds
}) {
  const {id: declarationId, declarantUserId, createdByDeclarantUserId, type: declarationType} = declaration
  const requestedConflictPolicy = data.conflictPolicy
  if (typeof requestedConflictPolicy !== 'string' || requestedConflictPolicy.trim().length === 0) {
    throw new Error(
      `data.conflictPolicy est requis. Valeurs autorisées: ${CHUNK_VALUE_CONFLICT_POLICIES.join(', ')}`
    )
  }

  const normalizedConflictPolicy = normalizeConflictPolicy(requestedConflictPolicy)
  if (normalizedConflictPolicy === null) {
    throw new Error(
      `data.conflictPolicy invalide. Valeurs autorisées: ${CHUNK_VALUE_CONFLICT_POLICIES.join(', ')}`
    )
  }

  let matchedPoints = 0
  let unmatchedPoints = 0
  let createdChunks = 0
  let createdValues = 0
  let sourceTotalWaterVolumeWithdrawn = 0
  let sourceTotalWaterVolumeDischarged = 0
  const chunkStatuses = []
  const declarantRole = await getDeclarantRole(declarantUserId, rootClient)
  const waterUseByKey = new Map()
  const fallbackWaterUse = await getFallbackChunkWaterUse({declarationType})

  async function resolveChunkWaterUse(chunk, client) {
    const input = {
      usageId: chunk.usageId,
      usage: chunk.usage
    }
    const cacheKey = JSON.stringify(input)

    if (cacheKey === '{}') {
      return null
    }

    if (!waterUseByKey.has(cacheKey)) {
      waterUseByKey.set(
        cacheKey,
        await resolveWaterUseInput(input, {declaration: true, required: false, client})
      )
    }

    return waterUseByKey.get(cacheKey)
  }

  async function writeChunk(chunk, client) {
    const pointPrelevementName = chunk.pointPrelevement
    const {minDate, maxDate} = chunk
    const waterUse = await resolveChunkWaterUse(chunk, client)
    const metricSummary = chunk.series
      .map(series => `${series.parameter}/${series.frequency}`)
      .join(', ')
    const valueCount = chunk.series.reduce((sum, series) => sum + (series.data?.length ?? 0), 0)

    logger.log(
      `Chunk: point="${pointPrelevementName}", metrics="${metricSummary}", minDate=${minDate}, maxDate=${maxDate}, values=${valueCount}`
    )

    const chunkStartDate = parseChunkBoundary(minDate)
    const chunkEndDate = parseChunkBoundary(maxDate)
    const chunkStart = chunkStartDate?.startOf('day').toDate()
    const chunkEnd = chunkEndDate?.endOf('day').toDate()

    /**
     * Identification du point de prélèvement associé
     *
     * Cas 1 : le point de prélèvement existe et le déclarant a un lien actif sur la période du chunk
     * Cas 2 : le point de prélèvement existe, une exploitation existe mais la période du chunk ne correspond pas
     * Cas 3 : le point de prélèvement existe, mais aucune exploitation n'existe pour le déclarant
     * Cas 4 : le point de prélèvement n'existe pas
     */

    const externalDeclarant = getChunkExternalDeclarant(chunk)
    let {
      pointPrelevementId,
      parsingInfo,
      matchedDeclarantUserId,
      matchedExploitation,
      candidatePointFlowType
    } = await resolveDeclarationChunkPoint({
      client,
      declarantUserId,
      declarantRole,
      pointPrelevementName,
      externalDeclarant,
      exploitationId: chunk.exploitationId,
      countingCode: chunk.countingCode,
      chunkStart,
      chunkEnd
    })
    if (pointPrelevementId) matchedPoints++
    else unmatchedPoints++

    const sourceFlowType = chunk.flowType
    const matchedPointFlowType = candidatePointFlowType

    if (
      pointPrelevementId
      && sourceFlowType
      && matchedPointFlowType
      && sourceFlowType !== matchedPointFlowType
    ) {
      const conflictingPointPrelevementId = pointPrelevementId
      pointPrelevementId = null
      matchedExploitation = null
      matchedDeclarantUserId = null
      matchedPoints--
      unmatchedPoints++
      parsingInfo = {
        case: 5,
        reason: 'POINT_FLOW_TYPE_MISMATCH',
        pointPrelevementName,
        pointPrelevementId: conflictingPointPrelevementId,
        sourceFlowType,
        pointFlowType: matchedPointFlowType
      }
      logger.warn(
        `Type de point incompatible: point="${pointPrelevementName}", source=${sourceFlowType}, point=${matchedPointFlowType}`
      )
    }

    const flowType = sourceFlowType ?? matchedPointFlowType
    const totalWaterVolume = computeTotalWaterVolumeForSeries(chunk.series, METRIC_TYPE_CODES.VOLUME)
    const totalWaterVolumeWithdrawn = flowType === POINT_FLOW_TYPES.PRELEVEMENT ? totalWaterVolume : 0
    const totalWaterVolumeDischarged = flowType === POINT_FLOW_TYPES.REJET ? totalWaterVolume : 0

    const isValidated = Boolean(pointPrelevementId)
    const instructionStatus = isValidated ? 'VALIDATED' : 'PENDING'
    const chunkWaterUse = waterUse ?? matchedExploitation?.usage ?? fallbackWaterUse

    if (shouldUpdateExploitationWaterUse(waterUse, matchedExploitation)) {
      const rootUsageId = getWaterUseRootId(waterUse)
      const usageIds = deferredExploitationUsageIds?.get(matchedExploitation.id) ?? new Set()

      usageIds.add(rootUsageId)

      if (deferredExploitationUsageIds) {
        deferredExploitationUsageIds.set(matchedExploitation.id, usageIds)
      } else {
        await addExploitationSecondaryUsage(matchedExploitation.id, rootUsageId, {client})
      }
    }

    const actorData = await buildChunkActorData({
      preleveurUserId: declarantRole === 'COLLECTEUR' ? null : declarantUserId,
      matchedPreleveurUserId: matchedDeclarantUserId,
      submittedByDeclarantUserId: createdByDeclarantUserId || declarantUserId,
      client
    })

    const newChunk = await client.chunk.create({
      data: {
        id: randomUUID(),
        instructionStatus,
        sourceId,
        pointPrelevementName,
        pointPrelevementId,
        exploitationId: pointPrelevementId ? matchedExploitation?.id ?? null : null,
        flowType,
        ...actorData,
        usageId: chunkWaterUse.id,
        minDate: chunkStart,
        maxDate: chunkEnd,
        parsingInfo: {
          ...getObjectMetadata(parsingInfo),
          ...(pointPrelevementId
            ? {pointAssociationOrigin: POINT_ASSOCIATION_ORIGINS.AUTOMATIC}
            : {})
        },
        metadata: {
          ...getObjectMetadata(chunk.metadata),
          declaredExploitationId: chunk.exploitationId ?? null,
          countingCode: chunk.countingCode ?? null,
          externalDeclarant,
          sourceFlowType,
          flowType,
          totalWaterVolume,
          totalWaterVolumeWithdrawn,
          totalWaterVolumeDischarged,
          metrics: chunk.series.map(series => ({
            parameter: series.parameter,
            unit: series.unit,
            frequency: series.frequency,
            valueCount: series.data?.length ?? 0,
            metadata: getObjectMetadata(series.metadata)
          }))
        }
      }
    })

    if (pointPrelevementId) {
      await syncDeclarantZonesFromPoint({
        declarantUserIds: [
          declarantUserId,
          createdByDeclarantUserId,
          actorData.preleveurUserId,
          actorData.submittedByDeclarantUserId,
          actorData.collecteurUserId
        ],
        pointPrelevementId,
        source: 'DECLARATION',
        client
      })
    }

    createdChunks++
    chunkStatuses.push(newChunk)

    logger.log(
      `Chunk créé: id=${newChunk.id}, pointId=${newChunk.pointPrelevementId ?? 'null'}, parsingInfo=${parsingInfo?.reason ?? 'n/a'}`
    )

    const rawValues = chunk.series.flatMap(series =>
      (series.data ?? []).map(datum => ({
        datum,
        parameter: series.parameter,
        unit: series.unit,
        frequency: series.frequency
      }))
    )

    if (rawValues.length === 0) {
      logger.warn(`Chunk sans valeurs: chunkId=${newChunk.id}`)
      return newChunk.id
    }

    const valueRows = rawValues
      .map(({datum, parameter, unit, frequency}) => {
        const numberValue = Number(datum.value)
        const {periodEnd, periodStart, error: periodError} = resolveTemporalPeriod(datum, frequency)
        if (periodError || !Number.isFinite(numberValue)) {
          return null
        }

        return {
          id: randomUUID(),
          chunkId: newChunk.id,
          metricTypeCode: parameter,
          unit,
          frequency,
          periodStart,
          periodEnd,
          valueKind: 'DECLARED',
          value: numberValue
        }
      })
      .filter(Boolean)

    if (valueRows.length === 0) {
      logger.warn(`Chunk sans valeur temporelle valide: chunkId=${newChunk.id}`)
      return newChunk.id
    }

    const conflictResolution = await applyConflictPolicyForIncomingChunkValues({
      pointPrelevementId,
      exploitationId: pointPrelevementId ? matchedExploitation?.id ?? null : null,
      preleveurUserId: actorData.preleveurUserId,
      valueRows,
      requestedPolicy: normalizedConflictPolicy,
      replaceComment: 'AUTO_REPLACED_BY_INGEST',
      replacementSourceId: sourceId,
      replacementMetadata: {
        declarationType: declarationType ?? null,
        incomingChunkId: newChunk.id
      },
      deferredReplacedSourceIds,
      client
    })

    const valueRowsToInsert = conflictResolution.valueRowsToInsert ?? valueRows
    const skippedValueCount = conflictResolution.skippedValueCount ?? 0
    const hasFilteredValues = valueRowsToInsert.length !== valueRows.length

    if (hasFilteredValues) {
      const filteredTotalWaterVolume = computeTotalWaterVolumeForValueRows(
        valueRowsToInsert,
        METRIC_TYPE_CODES.VOLUME
      )
      const filteredTotalWaterVolumeWithdrawn = flowType === POINT_FLOW_TYPES.PRELEVEMENT
        ? filteredTotalWaterVolume
        : 0
      const filteredTotalWaterVolumeDischarged = flowType === POINT_FLOW_TYPES.REJET
        ? filteredTotalWaterVolume
        : 0
      const {minDate: filteredMinDate, maxDate: filteredMaxDate} = getValueRowsBounds(
        valueRowsToInsert,
        chunkStart,
        chunkEnd
      )

      await client.chunk.update({
        where: {id: newChunk.id},
        data: {
          minDate: filteredMinDate,
          maxDate: filteredMaxDate,
          parsingInfo: {
            ...getObjectMetadata(newChunk.parsingInfo),
            valuesSkipped: skippedValueCount > 0,
            conflictPolicy: normalizedConflictPolicy,
            conflictReason: 'CHUNK_VALUES_CONFLICT',
            skippedValueCount,
            insertedValueCount: valueRowsToInsert.length
          },
          metadata: {
            ...getObjectMetadata(newChunk.metadata),
            totalWaterVolume: filteredTotalWaterVolume,
            totalWaterVolumeWithdrawn: filteredTotalWaterVolumeWithdrawn,
            totalWaterVolumeDischarged: filteredTotalWaterVolumeDischarged,
            metrics: buildMetricMetadataForValueRows(chunk.series, valueRowsToInsert)
          }
        }
      })
    }

    const insertedTotalWaterVolume = computeTotalWaterVolumeForValueRows(
      valueRowsToInsert,
      METRIC_TYPE_CODES.VOLUME
    )
    const insertedTotalWaterVolumeWithdrawn = flowType === POINT_FLOW_TYPES.PRELEVEMENT
      ? insertedTotalWaterVolume
      : 0
    const insertedTotalWaterVolumeDischarged = flowType === POINT_FLOW_TYPES.REJET
      ? insertedTotalWaterVolume
      : 0

    sourceTotalWaterVolumeWithdrawn += insertedTotalWaterVolumeWithdrawn
    sourceTotalWaterVolumeDischarged += insertedTotalWaterVolumeDischarged

    if (conflictResolution.shouldSkip) {
      logger.warn(
        `Valeurs du chunk ignorées à cause d'un conflit existant: chunkId=${newChunk.id}, policy=${normalizedConflictPolicy}, skipped=${skippedValueCount}`
      )

      return newChunk.id
    }

    await client.chunkValue.createMany({
      data: valueRowsToInsert
    })
    createdValues += valueRowsToInsert.length
    logger.log(`Valeurs insérées: chunkId=${newChunk.id}, count=${valueRowsToInsert.length}, skipped=${skippedValueCount}`)
    return newChunk.id
  }

  // A withdrawal can run between chunks. The remaining chunks then stop before writing.
  for (const chunk of groupSeriesIntoChunks(data.series)) {
    await withClientTransaction(rootClient, async tx => {
      await lockActiveDeclaration(tx, declarationId)
      const chunkId = await writeChunk(chunk, tx)
      await refreshChunkValueSummaries([chunkId], {client: tx})
    }, {maxWait: 30_000, timeout: 180_000})
  }

  await completeDeclarationSourceIngestion({
    declarationId,
    sourceId,
    globalInstructionStatus: computeGlobalPointMatchingStatus(chunkStatuses),
    metadata: {
      totalWaterVolumeWithdrawn: sourceTotalWaterVolumeWithdrawn,
      totalWaterVolumeDischarged: sourceTotalWaterVolumeDischarged
    }
  }, {client: rootClient})

  logger.log(`Source complétée: id=${sourceId}, status=COMPLETED`)
  logger.log(
    `Résumé: series=${data.series.length}, chunks=${createdChunks}, values=${createdValues}, matchedPoints=${matchedPoints}, unmatchedPoints=${unmatchedPoints}`
  )
}

export async function prepareDeclarationSourceForIngestion({
  declaration,
  client = prisma
}) {
  return client.$transaction(async tx => {
    await lockActiveDeclaration(tx, declaration.id)
    const existingSource = await tx.source.findUnique({
      where: {declarationId: declaration.id},
      select: {
        id: true,
        metadata: true
      }
    })
    const metadata = getDeclarationSourceMetadata({
      declaration,
      existingMetadata: existingSource?.metadata
    })

    if (existingSource) {
      const previousDeclarantUserIds = await getDeclarantUserIdsForSourceActivity(
        existingSource.id,
        {client: tx}
      )

      await tx.chunk.deleteMany({
        where: {sourceId: existingSource.id}
      })

      const source = await tx.source.update({
        where: {id: existingSource.id},
        data: {
          type: 'DECLARATION',
          status: 'PROCESSING',
          globalInstructionStatus: 'TO_INSTRUCT',
          metadata
        }
      })

      await refreshDeclarantsLastDeclarationAt(previousDeclarantUserIds, {client: tx})
      return source
    }

    return tx.source.create({
      data: {
        type: 'DECLARATION',
        status: 'PROCESSING',
        declarationId: declaration.id,
        metadata
      }
    })
  }, DECLARATION_REPROCESSING_TRANSACTION_OPTIONS)
}

export async function completeDeclarationSourceIngestion({
  declarationId,
  sourceId,
  globalInstructionStatus,
  metadata = {}
}, {
  client = prisma
} = {}) {
  return withClientTransaction(client, async tx => {
    await lockActiveDeclaration(tx, declarationId)
    const source = await tx.source.findUnique({
      where: {id: sourceId},
      select: {metadata: true}
    })

    const updatedSource = await tx.source.update({
      where: {id: sourceId},
      data: {
        status: 'COMPLETED',
        globalInstructionStatus,
        metadata: {
          ...getObjectMetadata(source?.metadata),
          ...metadata
        }
      }
    })

    await refreshSourceDeclarantsLastDeclarationAt(sourceId, {client: tx})

    return updatedSource
  }, DECLARATION_REPROCESSING_TRANSACTION_OPTIONS)
}

export async function markDeclarationSourceIngestionFailed({
  declarationId,
  expectedProcessingStartedAt,
  expectedProcessingQueuedAt,
  error,
  metadata,
  logger = createLogger(),
  client = prisma
}) {
  const failure = await markDeclarationIngestionProcessingFailed({
    declarationId,
    expectedProcessingStartedAt,
    expectedProcessingQueuedAt,
    error,
    metadata,
    client
  })

  // Derived activity must not roll back the failure state or hide its cause.
  if (failure.sourceId) {
    try {
      await refreshSourceDeclarantsLastDeclarationAt(failure.sourceId, {client})
    } catch (refreshError) {
      logger.error('[declaration-ingestion] Failed to refresh activity after failure', {
        declarationId,
        error: getErrorMessage(refreshError)
      })
      Sentry.captureException(refreshError)
    }
  }

  return failure
}

export async function ingestDeclarationSeries({
  declarationId,
  data,
  errors = [],
  processingMetadata,
  client = prisma,
  logger = createLogger()
}) {
  logger.log(`Ingestion des données parsées pour la déclaration ${declarationId}`)

  const declaration = await getDeclarationWithFiles(declarationId, client)

  if (!declaration) {
    logger.error(`Déclaration ${declarationId} introuvable`)
    Sentry.captureException(new Error(`Déclaration ${declarationId} introuvable`))
    throw new Error(`Déclaration ${declarationId} introuvable`)
  }

  assertDeclarationActive(declaration)
  if (NATIVE_DECLARATION_TYPES.has(declaration.type)) {
    return ingestNativeDeclaration({declaration, data, errors, processingMetadata, client})
  }

  for (const error of errors) {
    logger.warn(typeof error === 'string' ? error : JSON.stringify(error))
  }

  if (!data?.series?.length) {
    logger.log('Aucune série à importer')
    return {
      sourceId: null,
      imported: false
    }
  }

  logger.log(`Séries à ingérer: ${data.series.length}`)
  const deferredReplacedSourceIds = new Set()
  const deferredExploitationUsageIds = new Map()

  let previousChunks
  let source

  try {
    previousChunks = await client.chunk.findMany({
      where: {
        source: {
          declarationId: declaration.id
        },
        pointPrelevementId: {
          not: null
        }
      },
      select: {
        pointPrelevementId: true
      }
    })

    source = await prepareDeclarationSourceForIngestion({declaration, client})
    logger.log(`Source préparée: id=${source.id}, type=${source.type}, status=PROCESSING`)

    await createChunksFromData({
      data, declaration, sourceId: source.id, logger, client, deferredExploitationUsageIds, deferredReplacedSourceIds
    })

    await client.$transaction(async tx => {
      await lockActiveDeclaration(tx, declaration.id)
      for (const [exploitationId, usageIds] of [...deferredExploitationUsageIds.entries()]
        .sort(([leftId], [rightId]) => leftId.localeCompare(rightId))) {
        for (const usageId of usageIds) {
          await addExploitationSecondaryUsage(exploitationId, usageId, {client: tx})
        }
      }
    }, {isolationLevel: 'Serializable'})

    await markDeclarationProcessingCompleted({
      declarationId: declaration.id,
      metadata: {
        ...getObjectMetadata(processingMetadata),
        sourceId: source.id,
        imported: true
      },
      client
    })
  } catch (error) {
    if (error?.data?.code === 'DECLARATION_WITHDRAWN') throw error
    try {
      await markDeclarationSourceIngestionFailed({
        declarationId: declaration.id,
        expectedProcessingStartedAt: declaration.processingStartedAt,
        expectedProcessingQueuedAt: declaration.processingQueuedAt,
        error,
        metadata: {...getObjectMetadata(processingMetadata), phase: 'ingest-series'},
        logger,
        client
      })
    } catch (reportingError) {
      logger.error('[declaration-ingestion] Failed to record ingestion failure', {
        declarationId: declaration.id,
        error: getErrorMessage(reportingError)
      })
      Sentry.captureException(reportingError)
    }

    throw error
  }

  // Both processing states are committed. A failed derived refresh must not
  // trigger BullMQ to ingest the same successful payload again.
  const refreshes = [
    {
      phase: 'replaced-sources',
      run: () => refreshReplacedSourcesAfterConflict([...deferredReplacedSourceIds], client)
    },
    {
      phase: 'available-dates',
      run: () => refreshMostRecentAvailableDateForDeclarantPoints({
        declarantUserId: declaration.declarantUserId,
        pointPrelevementIds: previousChunks.map(chunk => chunk.pointPrelevementId),
        client
      })
    }
  ]
  for (const refresh of refreshes) {
    try {
      await refresh.run()
    } catch (error) {
      logger.error('[declaration-ingestion] Failed to refresh derived data', {
        declarationId: declaration.id,
        phase: refresh.phase,
        error: getErrorMessage(error)
      })
      Sentry.captureException(error)
    }
  }

  return {
    sourceId: source.id,
    imported: true
  }
}

/**
 * Ancien point d'entrée BullMQ API.
 * Le traitement a été déplacé dans la brique d'orchestration.
 */
export async function processDeclaration(declarationId) {
  throw new Error(
    `processDeclaration(${declarationId}) ne doit plus être exécuté dans l’API PE. Le parsing est maintenant porté par la brique d’orchestration.`
  )
}

async function getDeclarationWithFiles(declarationId, client = prisma) {
  return client.declaration.findFirst({
    where: {id: declarationId},
    include: {files: true}
  })
}

function computeTotalWaterVolume(chunk, parameterName) {
  if (chunk.parameter !== parameterName) {
    return 0
  }

  let total = 0

  for (const datum of chunk.data ?? []) {
    const value = Number(datum.value)
    if (!Number.isNaN(value)) {
      total += value
    }
  }

  return total
}
