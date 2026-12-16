import {randomUUID} from 'node:crypto'
import {Prisma} from '@prisma/client'
import {prisma} from '../../db/prisma.js'
import {MIN_TIME_STEP_MINUTES} from '../util/temporal-discretization.js'
import {NON_REJECTED_CHUNK_INSTRUCTION_STATUSES} from '../constants/chunk-statuses.js'
import {
  LEGACY_METRIC_TYPE_CODES,
  METRIC_TYPE_CODES,
  getCompatibleMetricTypeCodes
} from '../constants/metric-type-codes.js'
import {refreshVolumeMetadataForSourceIds} from './volume-totals.js'
import {manualQuickChunkSql, quickSeriesExploitationSql, quickSeriesOwnerSql} from './quick-declaration-series.js'
import {orangeIndexPartitionSql} from './orange-connector-identity.js'

/** Séries d’index telles qu’ingérées par l’API déclaration ou le connecteur compte de service. */
export const INDEX_METRIC_TYPE_CODES = [METRIC_TYPE_CODES.INDEX, LEGACY_METRIC_TYPE_CODES.RELEVE_INDEX]

// Manual readings represent a calendar date. Their stored 15-minute duration
// is a technical encoding and must not turn adjacent declared days into overlaps.
export function indexCoverageDateSql(manual) {
  return Prisma.sql`CASE WHEN ${manual} THEN v."periodStart" ELSE v."periodEnd" END`
}

// Initial online readings used a zero-duration interval. A later reading on
// that same day replaces it in the sequence just like a modern online reading.
export function indexOrderingDateSql(manual) {
  return Prisma.sql`CASE WHEN ${manual} AND v."periodEnd" = v."periodStart"
    THEN v."periodStart" + ${MIN_TIME_STEP_MINUTES} * interval '1 minute' ELSE v."periodEnd" END`
}

export const VOLUME_METRIC_CODE = METRIC_TYPE_CODES.VOLUME
const VOLUME_METRIC_CODES = getCompatibleMetricTypeCodes(VOLUME_METRIC_CODE)

// A reported change has no known replacement date. Keep the declared readings,
// but never bridge across their campaign interval, even through other sources.
function campaignBlockedWindows(where) {
  return Prisma.sql`
    SELECT c."pointPrelevementId", c."preleveurUserId", c."exploitationId", c."compteurId",
      MIN(v."periodEnd") AS "blockedStart", MAX(v."periodEnd") AS "blockedEnd"
    FROM "Chunk" c JOIN "Source" s ON s.id = c."sourceId"
    JOIN "ChunkValue" v ON v."chunkId" = c.id
    WHERE c.metadata->>'campaignMeterChangeBlocked' = 'true'
      AND c.metadata->>'collectionCampaignId' IS NOT NULL
      AND s.status = 'COMPLETED' AND c."instructionStatus" <> 'REJECTED'
      AND v."valueKind" = 'DECLARED' AND v."metricTypeCode" IN (${Prisma.join(INDEX_METRIC_TYPE_CODES)})
      ${where}
    GROUP BY c."pointPrelevementId", c."preleveurUserId", c."exploitationId", c."compteurId", c."sourceId"
  `
}

export async function suppressCampaignMeterVolumes(tx, campaignId, compteurIds) {
  if (!compteurIds.length) return
  const rows = await tx.$queryRaw`
    WITH blocked AS (${campaignBlockedWindows(Prisma.sql`AND c.metadata->>'collectionCampaignId' = ${campaignId}
      AND c."compteurId" IN (${Prisma.join(compteurIds.map(id => Prisma.sql`${id}::uuid`))})`)})
    SELECT v.id, c."sourceId" FROM "ChunkValue" v JOIN "Chunk" c ON c.id = v."chunkId"
    WHERE c."calculationStrategy" = 'GENERIC' AND v."valueKind" = 'COMPUTED'
      AND v."metricTypeCode" IN (${Prisma.join(VOLUME_METRIC_CODES)})
      AND EXISTS (SELECT 1 FROM blocked b WHERE b."pointPrelevementId" = c."pointPrelevementId"
        AND b."preleveurUserId" IS NOT DISTINCT FROM c."preleveurUserId"
        AND b."exploitationId" IS NOT DISTINCT FROM c."exploitationId" AND b."compteurId" = c."compteurId"
        AND v."periodStart" < b."blockedEnd" AND v."periodEnd" > b."blockedStart")
  `
  if (!rows.length) return
  await tx.chunkValue.deleteMany({where: {id: {in: rows.map(row => row.id)}, valueKind: 'COMPUTED'}})
  await refreshVolumeMetadataForSourceIds([...new Set(rows.map(row => row.sourceId))], tx)
}

const RECONSTRUCTION_LOCK_NAMESPACE = 'volumes-from-index'
const RECONSTRUCTION_TRANSACTION_OPTIONS = {
  maxWait: 10_000,
  timeout: 60_000
}
export async function lockPointForReconstruction(tx, pointId) {
  await tx.$executeRaw`
    SELECT pg_advisory_xact_lock(
      hashtext(${RECONSTRUCTION_LOCK_NAMESPACE}),
      hashtext(${pointId})
    )
  `
}

function isIndexMetricCode(code) {
  return INDEX_METRIC_TYPE_CODES.includes(code)
}

function getChunkSkipReason({hasDeclaredVolume, onlyIndexDeclared}) {
  if (hasDeclaredVolume) {
    return 'DECLARED_VOLUME_PRESENT'
  }

  if (!onlyIndexDeclared) {
    return 'NOT_INDEX_ONLY_DECLARED'
  }

  return null
}

function canClearOrphanVolumes(chunk, declared) {
  return chunk.autoCalculateVolumes !== false && chunk.calculationStrategy === 'GENERIC' && declared.length === 0
}

// Keep the full reconstruction path for imports. A manual correction can
// change disjoint pairs, with other readings in the very same file chunk.
function intervalScope(chunks, intervals) {
  if (!intervals) return {readings: Prisma.empty, endings: Prisma.empty, deleteFilter: {}}

  const readingIds = intervals.added.flatMap(row => [row.previousId, row.id])
  const endingIds = intervals.added.map(row => row.id)
  const periodKey = (chunkId, row) => [chunkId, +row.periodStart, +row.periodEnd].join('/')
  const periods = new Set([...intervals.removed, ...intervals.added].map(row => periodKey(row.chunkId, row)))
  const ids = chunks.flatMap(chunk => chunk.chunkValues
    .filter(v => v.valueKind === 'COMPUTED' && periods.has(periodKey(chunk.id, v)))
    .map(v => v.id))
  return {
    readings: Prisma.sql`AND v.id = ANY(${readingIds}::uuid[])`,
    // Don't publish an artificial bridge between disjoint pairs.
    endings: Prisma.sql`AND id = ANY(${endingIds}::uuid[])`,
    deleteFilter: {id: {in: ids}}
  }
}

export async function reconstructVolumesForChunks(chunks, client, {inspectWithdrawals = false, intervals} = {}) {
  const chunkStates = new Map()
  const pointIds = [...new Set(chunks.map(chunk => chunk.pointPrelevementId).filter(Boolean))]
  if (pointIds.length !== 1) {
    throw new Error('reconstructVolumesForChunks requires chunks from a single point')
  }

  const pointId = pointIds[0]

  for (const chunk of chunks) {
    const declared = chunk.chunkValues.filter(v => v.valueKind === 'DECLARED')
    const declaredMetricCodes = [...new Set(declared.map(v => v.metricTypeCode))]
    const hasDeclaredVolume = declared.some(v => VOLUME_METRIC_CODES.includes(v.metricTypeCode))
    const onlyIndexDeclared
      = declaredMetricCodes.length > 0 && declaredMetricCodes.every(isIndexMetricCode)
    const reason = chunk.autoCalculateVolumes === false
      ? 'MANUAL_PUBLICATION_REQUIRED'
      : chunk.calculationStrategy !== 'GENERIC'
        ? 'NON_GENERIC_CALCULATION'
        : getChunkSkipReason({hasDeclaredVolume, onlyIndexDeclared})

    const state = {
      chunkId: chunk.id,
      eligible: reason === null,
      reason,
      clearOrphanVolumes: canClearOrphanVolumes(chunk, declared),
      created: 0
    }
    chunkStates.set(chunk.id, state)
  }

  const eligibleChunkIds = [...chunkStates.values()]
    .filter(state => state.eligible)
    .map(state => state.chunkId)
  const chunksToClear = [...chunkStates.values()]
    .filter(state => state.eligible || state.clearOrphanVolumes)
    .map(state => state.chunkId)

  const scope = intervalScope(chunks, intervals)
  const computedRows = await client.$queryRaw`
    WITH blocked AS (${campaignBlockedWindows(Prisma.sql`AND c."pointPrelevementId" = ${pointId}::uuid`)}),
    direct_volumes AS (
      SELECT ${quickSeriesOwnerSql} AS "preleveurUserId", ${quickSeriesExploitationSql} AS "exploitationId", c."compteurId", ${orangeIndexPartitionSql()} AS partition,
        v."periodStart", v."periodEnd"
      FROM "Chunk" c JOIN "Source" s ON s.id = c."sourceId" JOIN "ChunkValue" v ON v."chunkId" = c.id
      WHERE c."pointPrelevementId" = ${pointId}::uuid AND s.status = 'COMPLETED'
        AND c."calculationStrategy" = 'GENERIC' AND c."instructionStatus" <> 'REJECTED'
        AND v."valueKind" = 'DECLARED' AND v."metricTypeCode" IN (${Prisma.join(VOLUME_METRIC_CODES)})
    ), eligible_chunks AS (
      SELECT c.id, ${quickSeriesOwnerSql} AS "preleveurUserId", ${quickSeriesExploitationSql} AS "exploitationId", c."compteurId",
        ${orangeIndexPartitionSql()} AS "connectorIndexPartition", ${manualQuickChunkSql} AS manual
      FROM "Chunk" c
      JOIN "Source" s ON s.id = c."sourceId"
      WHERE c."pointPrelevementId" = ${pointId}::uuid
        AND s.status = 'COMPLETED'
        AND c."calculationStrategy" = 'GENERIC'
        AND c."autoCalculateVolumes" = true
        AND c.id = ANY(${eligibleChunkIds}::uuid[])
    ),
    raw_idx AS (
      SELECT
        v.id,
        v."chunkId",
        ec."preleveurUserId",
        ec."exploitationId",
        ec."compteurId",
        ec."connectorIndexPartition", COALESCE(ec.manual, false) AS manual,
        ${indexOrderingDateSql(Prisma.sql`ec.manual`)} AS date, v."periodEnd" AS "storedDate",
        ${indexCoverageDateSql(Prisma.sql`ec.manual`)} AS "coverageDate",
        v.value::numeric AS value,
        COALESCE(v.unit, 'm³') AS unit,
        v.frequency,
        v."createdAt", CASE WHEN ec.manual THEN v."chunkId" ELSE v.id END AS "tieBreaker"
      FROM "ChunkValue" v
      JOIN eligible_chunks ec ON ec.id = v."chunkId"
      WHERE v."valueKind" = 'DECLARED'
        AND v."metricTypeCode" IN (${Prisma.join(INDEX_METRIC_TYPE_CODES)})
        ${scope.readings}
    ),
    dedup AS (
      SELECT DISTINCT ON ("preleveurUserId", "exploitationId", "compteurId", "connectorIndexPartition", date)
        id,
        "preleveurUserId",
        "exploitationId",
        "compteurId",
        "connectorIndexPartition",
        date, "coverageDate", "storedDate", manual,
        value,
        "chunkId",
        unit,
        frequency
      FROM raw_idx
      ORDER BY "preleveurUserId", "exploitationId", "compteurId", "connectorIndexPartition", date, "createdAt" DESC, "tieBreaker" DESC, id DESC
    ),
    calc AS (
      SELECT
        id,
        "chunkId",
        "preleveurUserId",
        "exploitationId", "compteurId", "connectorIndexPartition",
        LAG("storedDate") OVER series AS "periodStart",
        "storedDate" AS "periodEnd", "coverageDate" AS "coverageEnd",
        LAG("coverageDate") OVER series AS "coverageStart",
        value < LAG(value) OVER series AND (manual OR LAG(manual) OVER series) AS "manualDecrease",
        CASE
          WHEN value >= LAG(value) OVER series THEN value - LAG(value) OVER series
          WHEN LAG(value) OVER series IS NOT NULL AND NOT (manual OR LAG(manual) OVER series) THEN value
        END AS volume,
        unit,
        frequency
      FROM dedup WINDOW series AS (PARTITION BY "preleveurUserId", "exploitationId", "compteurId", "connectorIndexPartition" ORDER BY date)
    )
    ${inspectWithdrawals ? Prisma.sql`SELECT v.id, c."sourceId", v.value AS volume FROM calc
      JOIN "ChunkValue" v ON v."chunkId" = calc."chunkId" AND v."periodStart" = calc."periodStart" AND v."periodEnd" = calc."periodEnd"
      JOIN "Chunk" c ON c.id = v."chunkId"
      WHERE calc."manualDecrease" AND v."valueKind" = 'COMPUTED' AND v."metricTypeCode" IN (${Prisma.join(VOLUME_METRIC_CODES)})`
      : Prisma.sql`SELECT "chunkId", "periodStart", "periodEnd", volume, unit, frequency FROM calc
      WHERE "periodStart" IS NOT NULL AND volume IS NOT NULL
        ${scope.endings}`}
      AND NOT EXISTS (SELECT 1 FROM direct_volumes d
        WHERE d."preleveurUserId" IS NOT DISTINCT FROM calc."preleveurUserId"
          AND d."exploitationId" IS NOT DISTINCT FROM calc."exploitationId"
          AND d."compteurId" IS NOT DISTINCT FROM calc."compteurId"
          AND d.partition IS NOT DISTINCT FROM calc."connectorIndexPartition"
          AND calc."coverageStart" < d."periodEnd" AND calc."coverageEnd" > d."periodStart")
      AND NOT EXISTS (SELECT 1 FROM blocked b WHERE b."preleveurUserId" IS NOT DISTINCT FROM calc."preleveurUserId"
        AND b."exploitationId" IS NOT DISTINCT FROM calc."exploitationId" AND b."compteurId" = calc."compteurId"
        AND calc."periodStart" < b."blockedEnd" AND calc."periodEnd" > b."blockedStart")
  `

  if (inspectWithdrawals) return computedRows

  const rowsByChunkId = new Map()
  for (const row of computedRows) {
    const rows = rowsByChunkId.get(row.chunkId) ?? []
    rows.push(row)
    rowsByChunkId.set(row.chunkId, rows)
  }

  if (chunksToClear.length > 0) {
    await client.chunkValue.deleteMany({
      where: {
        ...scope.deleteFilter,
        chunkId: {in: chunksToClear},
        metricTypeCode: {in: VOLUME_METRIC_CODES},
        valueKind: 'COMPUTED'
      }
    })

    if (computedRows.length > 0) {
      await client.chunkValue.createMany({
        data: computedRows.map(row => ({
          id: randomUUID(),
          chunkId: row.chunkId,
          metricTypeCode: VOLUME_METRIC_CODE,
          unit: row.unit ?? 'm³',
          frequency: row.frequency,
          periodStart: row.periodStart,
          periodEnd: row.periodEnd,
          valueKind: 'COMPUTED',
          value: Number(row.volume)
        }))
      })
    }
  }

  for (const state of chunkStates.values()) {
    if (!state.eligible) {
      continue
    }

    const created = (rowsByChunkId.get(state.chunkId) ?? []).length
    state.created = created
    state.reason = created === 0 ? 'NO_INTERVAL_ENDING_IN_CHUNK' : null
  }

  const chunksUpdated = eligibleChunkIds.length
  const volumesCreated = computedRows.length

  const details = chunks.map(chunk => {
    const state = chunkStates.get(chunk.id)
    return {
      chunkId: chunk.id,
      created: state?.created ?? 0,
      skipped: !state?.eligible,
      reason: state?.reason ?? null
    }
  })

  return {chunksConsidered: chunks.length, chunksUpdated, volumesCreated, details}
}

async function loadReconstructionChunks(tx, pointId, scope = {}) {
  const legacyCandidates = scope.exploitationId ? await tx.$queryRaw`
    SELECT c.id FROM "Chunk" c JOIN "Source" s ON s.id = c."sourceId"
    WHERE c."pointPrelevementId" = ${pointId}::uuid AND c."exploitationId" IS NULL
      AND ${quickSeriesExploitationSql} = ${scope.exploitationId}::uuid` : []
  return tx.chunk.findMany({
    where: {
      pointPrelevementId: pointId,
      ...(scope.chunkIds ? {id: {in: scope.chunkIds}} : {}),
      ...(scope.exploitationId ? {OR: [{exploitationId: scope.exploitationId}, {id: {in: legacyCandidates.map(row => row.id)}}]} : {}),
      ...(scope.compteurIds?.length ? {compteurId: {in: scope.compteurIds}} : {}),
      instructionStatus: {in: NON_REJECTED_CHUNK_INSTRUCTION_STATUSES},
      source: {status: 'COMPLETED'}
    },
    select: {
      id: true,
      sourceId: true,
      calculationStrategy: true,
      autoCalculateVolumes: true,
      pointPrelevementId: true,
      chunkValues: {
        select: {
          id: true,
          metricTypeCode: true,
          valueKind: true,
          periodStart: true,
          periodEnd: true,
          value: true,
          unit: true,
          frequency: true
        }
      }
    }
  })
}

export async function inspectHistoricalIndexDecreases(tx, pointId, {apply = false} = {}) {
  if (apply) await lockPointForReconstruction(tx, pointId)
  const chunks = await loadReconstructionChunks(tx, pointId)
  const obsolete = chunks.length ? await reconstructVolumesForChunks(chunks, tx, {inspectWithdrawals: true}) : []
  if (apply && obsolete.length > 0) {
    await tx.chunkValue.deleteMany({where: {id: {in: obsolete.map(row => row.id)}, valueKind: 'COMPUTED'}})
    await refreshVolumeMetadataForSourceIds([...new Set(obsolete.map(row => row.sourceId))], tx)
  }
  return {count: obsolete.length, volume: obsolete.reduce((total, row) => total.plus(row.volume), new Prisma.Decimal(0))}
}

/**
 * Reconstruit les volumes à partir des index pour tous les chunks rattachés à un point.
 *
 * @param {string} pointId
 * @returns {Promise<{ pointId: string, chunksConsidered: number, chunksUpdated: number, volumesCreated: number, details: Array<{ chunkId: string, created: number, skipped?: boolean, reason?: string }> }>}
 */
export async function reconstructVolumesFromIndexInTransaction(tx, pointId, scope = {}) {
  await lockPointForReconstruction(tx, pointId)

  const chunks = await loadReconstructionChunks(tx, pointId, scope)

  if (chunks.length === 0) {
    return {
      pointId,
      sourceIds: [],
      chunksConsidered: 0,
      chunksUpdated: 0,
      volumesCreated: 0,
      details: []
    }
  }

  const reconstruction = await reconstructVolumesForChunks(chunks, tx, {intervals: scope.intervals})
  const targetIds = scope.intervals && new Set([...scope.intervals.removed, ...scope.intervals.added].map(row => row.chunkId))
  const transactionResult = {
    pointId,
    sourceIds: [...new Set(chunks.filter(chunk => !targetIds || targetIds.has(chunk.id)).map(chunk => chunk.sourceId))],
    ...reconstruction
  }
  await refreshVolumeMetadataForSourceIds(transactionResult.sourceIds, tx)

  const {sourceIds, ...result} = transactionResult
  return result
}

export async function reconstructVolumesFromIndexForPoint(pointId) {
  return prisma.$transaction(tx => reconstructVolumesFromIndexInTransaction(tx, pointId), RECONSTRUCTION_TRANSACTION_OPTIONS)
}
