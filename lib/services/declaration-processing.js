import process from 'node:process'
import createHttpError from 'http-errors'

import {prisma} from '../../db/prisma.js'
import {notifyDeclarationUploaded} from './orchestration-client.js'

export const DECLARATION_PROCESSING_STATUS = Object.freeze({
  CREATED: 'CREATED',
  UPLOADED: 'UPLOADED',
  QUEUED: 'QUEUED',
  PROCESSING: 'PROCESSING',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  WITHDRAWN: 'WITHDRAWN'
})

// A replay can delete many values and refresh the affected declarants. Keep its
// transaction allowance bounded and local, rather than changing Prisma defaults.
export const DECLARATION_REPROCESSING_TRANSACTION_OPTIONS = Object.freeze({
  maxWait: 5000,
  timeout: 30_000
})

function getObjectMetadata(metadata) {
  return metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {}
}

function getErrorMessage(error) {
  return error?.message || String(error)
}

function withClientTransaction(client, callback) {
  return typeof client.$transaction === 'function'
    ? client.$transaction(callback)
    : callback(client)
}

export function assertDeclarationActive(declaration) {
  if (declaration.withdrawnAt || declaration.processingStatus === DECLARATION_PROCESSING_STATUS.WITHDRAWN) {
    throw createHttpError(410, 'Cette déclaration a été retirée.', {data: {code: 'DECLARATION_WITHDRAWN'}})
  }
}

// Take the same row lock as withdrawal before writing any processing result or issuing file links.
export async function lockActiveDeclaration(tx, id) {
  const [declaration] = await tx.$queryRaw`SELECT id, "withdrawnAt", "processingStatus", "processingCompletedAt" FROM "Declaration" WHERE id = ${id}::uuid FOR UPDATE`
  if (!declaration) throw createHttpError(404, 'Déclaration introuvable')
  assertDeclarationActive(declaration)
  return declaration
}

export function isDeclarationOrchestrationRequired() {
  return process.env.ORCHESTRATION_REQUIRED === 'true' || process.env.NODE_ENV === 'production'
}

async function createProcessingEvent({
  declarationId,
  status,
  message,
  metadata,
  createdByUserId,
  client = prisma
}) {
  await client.declarationProcessingEvent.create({
    data: {
      declarationId,
      status,
      message: message ?? null,
      metadata: metadata ?? undefined,
      createdByUserId: createdByUserId ?? null
    }
  })
}

export async function markDeclarationProcessingUploaded({
  declarationId,
  createdByUserId,
  metadata,
  client = prisma
}) {
  await withClientTransaction(client, async tx => {
    await lockActiveDeclaration(tx, declarationId)
    await tx.declaration.update({
      where: {id: declarationId},
      data: {
        processingStatus: DECLARATION_PROCESSING_STATUS.UPLOADED,
        processingError: null,
        processingFailedAt: null
      }
    })
    await createProcessingEvent({
      declarationId,
      status: DECLARATION_PROCESSING_STATUS.UPLOADED,
      message: 'Déclaration uploadée',
      metadata,
      createdByUserId,
      client: tx
    })
  })
}

export async function markDeclarationProcessingStarted({
  declarationId,
  createdByUserId,
  metadata,
  client = prisma
}) {
  await withClientTransaction(client, async tx => {
    const declaration = await lockActiveDeclaration(tx, declarationId)
    if (declaration.processingStatus === DECLARATION_PROCESSING_STATUS.COMPLETED) {
      // Retried context reads can arrive after the native batch was published.
      // An explicit replay resets the source to PENDING before asking for the context.
      const published = await tx.source.count({where: {declarationId, status: 'COMPLETED', metadata: {path: ['nativeTemporal'], equals: true}}})
      if (published) return
    }
    await tx.declaration.update({
      where: {id: declarationId},
      data: {
        processingStatus: DECLARATION_PROCESSING_STATUS.PROCESSING,
        processingStartedAt: new Date(),
        processingAttemptCount: {
          increment: 1
        },
        processingError: null,
        processingFailedAt: null
      }
    })
    await createProcessingEvent({
      declarationId,
      status: DECLARATION_PROCESSING_STATUS.PROCESSING,
      message: 'Traitement démarré',
      metadata,
      createdByUserId,
      client: tx
    })
  })
}

export async function markDeclarationProcessingCompleted({
  declarationId,
  createdByUserId,
  metadata,
  completedAt,
  client = prisma
}) {
  await withClientTransaction(client, async tx => {
    await lockActiveDeclaration(tx, declarationId)
    await tx.declaration.update({
      where: {id: declarationId},
      data: {
        processingStatus: DECLARATION_PROCESSING_STATUS.COMPLETED,
        processingCompletedAt: completedAt ?? new Date(),
        processingError: null,
        processingFailedAt: null
      }
    })
    await createProcessingEvent({
      declarationId,
      status: DECLARATION_PROCESSING_STATUS.COMPLETED,
      message: 'Traitement terminé',
      metadata,
      createdByUserId,
      client: tx
    })
  })
}

export async function markDeclarationProcessingFailed({
  declarationId,
  error,
  createdByUserId,
  metadata,
  client = prisma
}) {
  const message = getErrorMessage(error)

  await withClientTransaction(client, async tx => {
    await lockActiveDeclaration(tx, declarationId)
    await tx.declaration.update({
      where: {id: declarationId},
      data: {
        processingStatus: DECLARATION_PROCESSING_STATUS.FAILED,
        processingFailedAt: new Date(),
        processingError: message
      }
    })
    await createProcessingEvent({
      declarationId,
      status: DECLARATION_PROCESSING_STATUS.FAILED,
      message,
      metadata,
      createdByUserId,
      client: tx
    })
  })
}

// The attempt timestamps prevent a late error from replacing a newer replay or
// an already completed declaration. Source and declaration must change together.
export async function markDeclarationIngestionProcessingFailed({
  declarationId,
  expectedProcessingStartedAt,
  expectedProcessingQueuedAt,
  error,
  metadata,
  client = prisma
}) {
  const message = getErrorMessage(error)
  const failedAt = new Date()

  return withClientTransaction(client, async tx => {
    const updated = await tx.declaration.updateMany({
      where: {
        id: declarationId,
        processingStartedAt: expectedProcessingStartedAt ?? null,
        processingQueuedAt: expectedProcessingQueuedAt ?? null,
        withdrawnAt: null,
        processingStatus: {notIn: [DECLARATION_PROCESSING_STATUS.COMPLETED, DECLARATION_PROCESSING_STATUS.WITHDRAWN]}
      },
      data: {
        processingStatus: DECLARATION_PROCESSING_STATUS.FAILED,
        processingFailedAt: failedAt,
        processingError: message
      }
    })

    if (updated.count === 0) {
      return {recorded: false, sourceId: null}
    }

    const source = await tx.source.findUnique({
      where: {declarationId},
      select: {id: true, metadata: true}
    })

    if (source) {
      await tx.source.update({
        where: {id: source.id},
        data: {
          status: 'FAILED',
          globalInstructionStatus: 'TO_INSTRUCT',
          metadata: {
            ...getObjectMetadata(source.metadata),
            processingError: message,
            processingFailedAt: failedAt.toISOString()
          }
        }
      })
    }

    await createProcessingEvent({
      declarationId,
      status: DECLARATION_PROCESSING_STATUS.FAILED,
      message,
      metadata: {...getObjectMetadata(metadata), sourceId: source?.id ?? null},
      client: tx
    })

    return {recorded: true, sourceId: source?.id ?? null}
  })
}

export async function requestDeclarationProcessing({
  declarationId,
  createdByUserId,
  replay = false,
  required = isDeclarationOrchestrationRequired(),
  metadata,
  notify = notifyDeclarationUploaded,
  client = prisma
}) {
  try {
    const declaration = await client.declaration.findUnique({where: {id: declarationId}, select: {withdrawnAt: true, processingStatus: true}})
    if (!declaration) throw createHttpError(404, 'Déclaration introuvable')
    assertDeclarationActive(declaration)
    const orchestration = await notify({
      declarationId,
      required
    })

    if (orchestration?.queued) {
      await client.$transaction(async tx => {
        await lockActiveDeclaration(tx, declarationId)
        await tx.declaration.update({
          where: {id: declarationId},
          data: {
            processingStatus: DECLARATION_PROCESSING_STATUS.QUEUED,
            processingQueuedAt: new Date(),
            processingJobId: orchestration.jobId,
            processingError: null,
            processingFailedAt: null
          }
        })
        await createProcessingEvent({
          declarationId,
          status: DECLARATION_PROCESSING_STATUS.QUEUED,
          message: replay ? 'Rejeu demandé' : 'Traitement demandé',
          metadata: {
            ...getObjectMetadata(metadata),
            orchestration
          },
          createdByUserId,
          client: tx
        })
      })
    } else {
      await client.$transaction(async tx => {
        await lockActiveDeclaration(tx, declarationId)
        await createProcessingEvent({
          declarationId,
          status: DECLARATION_PROCESSING_STATUS.UPLOADED,
          message: replay ? 'Rejeu non mis en file' : 'Traitement non mis en file',
          metadata: {...getObjectMetadata(metadata), orchestration},
          createdByUserId,
          client: tx
        })
      })
    }

    return orchestration
  } catch (error) {
    if (error?.data?.code === 'DECLARATION_WITHDRAWN') throw error
    await markDeclarationProcessingFailed({
      declarationId,
      error,
      createdByUserId,
      metadata: {
        ...getObjectMetadata(metadata),
        replay
      },
      client
    })

    throw error
  }
}
