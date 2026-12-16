/* eslint-disable no-await-in-loop -- Acquire point locks and rebuild their series in the same order as edits. */
import {createHash} from 'node:crypto'
import {Prisma} from '@prisma/client'
import createHttpError from 'http-errors'
import {prisma} from '../../db/prisma.js'
import {getSourceActivityDeclarantUserIds, refreshDeclarantsLastDeclarationAt} from '../models/declarant.js'
import {refreshMostRecentAvailableDateForDeclarantPoints} from '../services/declaration-side-effects.js'
import {capturePublishedVolumes, compareQuickVolumes} from '../services/quick-declaration-impact.js'
import {quickSeriesExploitationSql, quickSeriesOwnerSql} from '../services/quick-declaration-series.js'
import {orangeIndexPartitionSql} from '../services/orange-connector-identity.js'
import {lockPointForReconstruction, reconstructVolumesFromIndexInTransaction} from '../services/volumes-from-index.js'
import {purgeWithdrawnFiles} from '../services/withdrawn-declaration-files.js'
import {isDatabaseWriteConflict} from '../util/database-write-conflict.js'
import {resourceIdSchema} from '../validation/resource-id.js'
import {withdrawQuickMeasures} from './quick-correction.js'

const forbidden = () => createHttpError(403, 'Vous ne pouvez pas supprimer cette déclaration.')
const stale = () => createHttpError(409, 'Les données ont changé. Vérifiez à nouveau les conséquences de la suppression.')
const filesSelect = {id: true, filename: true, storageKey: true}

// File withdrawal belongs to the original depositor, in their current authorised establishment.
export async function canWithdrawFile(client, user, declaration) {
  if (user.role !== 'DECLARANT' || declaration.dataSourceType !== 'SPREADSHEET' || declaration.importSourceId
    || declaration.collectionResponse || declaration.withdrawnAt || !declaration.files?.length) return false
  if ((declaration.createdByDeclarantUserId ?? declaration.declarantUserId) !== user.id) return false
  const chunks = declaration.source?.chunks ?? []
  const owners = new Set([declaration.declarantUserId, ...chunks.map(chunk => chunk.preleveurUserId).filter(Boolean)])
  owners.delete(user.id)
  if (!owners.size) return true
  const exploitations = await client.declarantPointPrelevement.findMany({
    where: {declarantUserId: {in: [...owners]}},
    select: {id: true, declarantUserId: true, pointPrelevementId: true, startDate: true, endDate: true,
      collecteurs: {where: {collecteurUserId: user.id}, select: {id: true}}}
  })
  const delegated = exploitation => exploitation.collecteurs.length > 0
  if ([...owners].some(owner => !exploitations.some(row => row.declarantUserId === owner && delegated(row)))) return false
  return chunks.every(chunk => {
    const owner = chunk.preleveurUserId ?? declaration.declarantUserId
    if (owner === user.id) return true
    const candidates = exploitations.filter(row => row.declarantUserId === owner && (chunk.exploitationId
      ? row.id === chunk.exploitationId
      : (!chunk.pointPrelevementId || row.pointPrelevementId === chunk.pointPrelevementId)
        && (!row.startDate || !chunk.maxDate || row.startDate <= chunk.maxDate)
        && (!row.endDate || !chunk.minDate || row.endDate >= chunk.minDate)))
    return candidates.length > 0 && candidates.every(delegated)
  })
}

async function withdrawFileMeasures(tx, declaration) {
  const chunks = declaration.source?.chunks ?? []
  const pointIds = [...new Set(chunks.map(chunk => chunk.pointPrelevementId).filter(Boolean))].sort()
  for (const point of pointIds) await lockPointForReconstruction(tx, point)
  // Rebuild only the ordinary series touched by this deposit. Other meters, operators
  // and telemetry streams can share the same point without sharing any index.
  const related = pointIds.length ? await tx.$queryRaw`
    WITH series AS (
      SELECT c.id, c."sourceId", c."pointPrelevementId", c."compteurId", c."calculationStrategy",
        ${quickSeriesOwnerSql} AS owner, ${quickSeriesExploitationSql} AS exploitation,
        ${orangeIndexPartitionSql()} AS stream
      FROM "Chunk" c JOIN "Source" s ON s.id = c."sourceId"
      WHERE c."pointPrelevementId" = ANY(${pointIds}::uuid[]) AND c."calculationStrategy" = 'GENERIC'
        AND c."instructionStatus" <> 'REJECTED' AND s.status = 'COMPLETED'
    )
    SELECT candidate.id, candidate."pointPrelevementId" FROM series candidate
    WHERE candidate."sourceId" <> ${declaration.source.id}::uuid AND EXISTS (
      SELECT 1 FROM series file WHERE file."sourceId" = ${declaration.source.id}::uuid
        AND file."pointPrelevementId" = candidate."pointPrelevementId"
        AND file.owner IS NOT DISTINCT FROM candidate.owner
        AND file.exploitation IS NOT DISTINCT FROM candidate.exploitation
        AND file."compteurId" IS NOT DISTINCT FROM candidate."compteurId"
        AND file.stream IS NOT DISTINCT FROM candidate.stream)` : []
  const ids = [...chunks, ...related].map(chunk => chunk.id)
  const capture = () => ids.length ? capturePublishedVolumes(tx, Prisma.sql`
    SELECT c.id, c."pointPrelevementId", c."compteurId", ${quickSeriesExploitationSql} AS "exploitationId"
    FROM "Chunk" c JOIN "Source" s ON s.id = c."sourceId"
    WHERE c.id = ANY(${ids}::uuid[]) AND c."instructionStatus" <> 'REJECTED' AND s.status = 'COMPLETED'`) : []
  const measurements = chunks.length
    ? await tx.chunkValue.count({where: {chunkId: {in: chunks.map(chunk => chunk.id)}}})
    : 0
  const before = await capture()
  if (declaration.source) {
    await tx.chunk.deleteMany({where: {sourceId: declaration.source.id}})
    await tx.source.update({where: {id: declaration.source.id}, data: {metadata: {
      withdrawn: true, totalWaterVolume: 0, totalWaterVolumeWithdrawn: 0, totalWaterVolumeDischarged: 0
    }}})
  }
  for (const point of pointIds) {
    const chunkIds = related.filter(chunk => chunk.pointPrelevementId === point).map(chunk => chunk.id)
    if (chunkIds.length) await reconstructVolumesFromIndexInTransaction(tx, point, {chunkIds})
  }
  const changes = compareQuickVolumes(before, await capture())
  const actors = getSourceActivityDeclarantUserIds({declaration, chunks})
  await refreshDeclarantsLastDeclarationAt(actors, {client: tx})
  for (const declarantUserId of new Set([declaration.declarantUserId, ...chunks.map(chunk => chunk.preleveurUserId).filter(Boolean)])) {
    await refreshMostRecentAvailableDateForDeclarantPoints({declarantUserId, pointPrelevementIds: pointIds, client: tx})
  }
  return {files: declaration.files.map(({filename}) => filename), measurements, changes}
}

class WithdrawalPreview extends Error {
  constructor(data) {
    super('Aperçu de suppression')
    this.data = data
  }
}

async function withdraw(req, res, next, preview) {
  try {
    const {declarationId} = req.params
    const actorUserId = req.authActor?.id ?? req.user.id
    const impersonationActor = req.auth?.impersonation ? [actorUserId] : []
    if (resourceIdSchema.required().validate(declarationId).error) throw createHttpError(404, 'Déclaration introuvable.')
    if (!preview && !/^[a-f0-9]{64}$/.test(req.body?.previewToken ?? '')) throw stale()
    const result = await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "Declaration" WHERE id = ${declarationId}::uuid FOR UPDATE`
      const declaration = await tx.declaration.findUnique({where: {id: declarationId}, include: {
        collectionResponse: {select: {id: true}}, files: {select: filesSelect, orderBy: {id: 'asc'}},
        source: {select: {id: true, metadata: true, chunks: {orderBy: {id: 'asc'}, select: {
          id: true, exploitationId: true, compteurId: true, pointPrelevementId: true, preleveurUserId: true,
          submittedByDeclarantUserId: true, collecteurUserId: true, minDate: true, maxDate: true, metadata: true
        }}}}
      }})
      if (!declaration) throw createHttpError(404, 'Déclaration introuvable.')
      if (declaration.withdrawnAt) {
        const event = await tx.declarationProcessingEvent.findFirst({where: {declarationId, status: 'WITHDRAWN'}, select: {metadata: true}})
        const effectiveUserId = event?.metadata?.effectiveUserId ?? declaration.withdrawnByUserId
        if (effectiveUserId !== req.user.id) throw forbidden()
        return {id: declaration.id, withdrawnAt: declaration.withdrawnAt}
      }
      if (declaration.collectionResponse || declaration.importSourceId) throw forbidden()
      let impact
      if (declaration.source?.metadata?.manualQuickDeclaration === true) {
        impact = await withdrawQuickMeasures(tx, {user: req.user, declarationId, actorUserId})
      } else {
        if (!await canWithdrawFile(tx, req.user, declaration)) throw forbidden()
        impact = await withdrawFileMeasures(tx, declaration)
      }
      const previewToken = createHash('sha256').update(JSON.stringify([req.user.id, declarationId,
        declaration.updatedAt, declaration.files.map(file => file.id), impact, ...impersonationActor])).digest('hex')
      if (preview) throw new WithdrawalPreview({...impact, previewToken})
      if (req.body.previewToken !== previewToken) throw stale()
      const withdrawnAt = new Date()
      if (!declaration.source) {
        // A file can be withdrawn before the first import job creates its source.
        // Keep its empty history entry in the source-based agent view as well.
        await tx.source.create({data: {declarationId, type: 'DECLARATION', status: 'COMPLETED', metadata: {withdrawn: true}}})
      }
      await tx.declaration.update({where: {id: declarationId}, data: {processingStatus: 'WITHDRAWN', withdrawnAt, withdrawnByUserId: actorUserId}})
      await tx.declarationProcessingEvent.create({data: {declarationId, status: 'WITHDRAWN', createdByUserId: actorUserId,
        message: 'Déclaration supprimée', metadata: {effectiveUserId: req.user.id, files: impact.files ?? [], measurements: impact.measurements ?? null}}})
      await tx.declarationReceipt.updateMany({where: {declarationId, status: {in: ['PENDING', 'PREPARING']}},
        data: {status: 'SKIPPED', failureCode: 'DECLARATION_WITHDRAWN'}})
      const keys = declaration.files.map(file => file.storageKey)
      if (keys.length) {
        await tx.withdrawnDeclarationFile.createMany({data: keys.map(storageKey => ({storageKey})), skipDuplicates: true})
        await tx.declarationFile.deleteMany({where: {declarationId}})
      }
      return {id: declarationId, withdrawnAt, keys}
    }, {isolationLevel: 'Serializable', timeout: 120_000, maxWait: 10_000})
    if (result.keys?.length) {
      // The private links have already been detached. The worker retries any pending storage keys.
      try {
        await purgeWithdrawnFiles({keys: result.keys})
      } catch {
        console.warn('Le nettoyage différé des fichiers de déclaration reprendra les suppressions en attente.')
      }
    }
    return res.json({success: true, data: {id: result.id, withdrawnAt: result.withdrawnAt}})
  } catch (error) {
    if (error instanceof WithdrawalPreview) return res.json({success: true, data: error.data})
    return next(isDatabaseWriteConflict(error) ? stale() : error)
  }
}

export const previewWithdrawal = (req, res, next) => withdraw(req, res, next, true)
export const confirmWithdrawal = (req, res, next) => withdraw(req, res, next, false)
