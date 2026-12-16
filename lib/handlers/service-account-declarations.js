import {NATIVE_DECLARATION_TYPES} from '../declaration-importer/native.js'
import createHttpError from 'http-errors'
import {prisma} from '../../db/prisma.js'
import createStorageClient from '../util/s3.js'
import {canServiceAccountAccessDeclarant} from '../models/service-account-declarant.js'
import {ingestDeclarationSeries} from '../declaration-importer/importer.js'
import {createLogger} from '../util/logger.js'
import {getDeclarationTypesByCodes} from '../models/declaration-type.js'
import {refreshSourceDeclarantsLastDeclarationAt} from '../models/declarant.js'
import {
  normalizeConflictPolicy,
  CHUNK_VALUE_CONFLICT_POLICIES
} from '../services/chunk-value-conflicts.js'
import {
  assertDeclarationActive,
  lockActiveDeclaration,
  markDeclarationProcessingFailed,
  markDeclarationProcessingStarted
} from '../services/declaration-processing.js'

const DECLARATIONS_BUCKET = 'declarations'
const UUID_REGEXP = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i

function getObjectMetadata(metadata) {
  return metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {}
}

function getDeclarationWhereFromIdentifier(identifier) {
  const trimmedIdentifier = String(identifier || '').trim()

  return UUID_REGEXP.test(trimmedIdentifier)
    ? {id: trimmedIdentifier}
    : {code: trimmedIdentifier.toUpperCase()}
}

function stringifyIngestionError(error) {
  if (typeof error === 'string') {
    return error
  }

  if (!error || typeof error !== 'object') {
    return String(error)
  }

  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

function formatIngestionError(error) {
  if (!error || typeof error !== 'object' || Array.isArray(error)) {
    return stringifyIngestionError(error)
  }

  const details = []
  if (typeof error.filename === 'string' && error.filename.trim()) {
    details.push(`Fichier ${error.filename.trim()}`)
  }

  if (typeof error.pointName === 'string' && error.pointName.trim()) {
    details.push(`Point ${error.pointName.trim()}`)
  }

  let message = stringifyIngestionError(error)
  if (typeof error.message === 'string') {
    message = error.message
  }

  if (typeof error.error === 'string') {
    message = error.error
  }

  if (message.trim()) {
    details.push(message.trim())
  }

  return details.join(' - ')
}

function buildIngestionErrorMessage(errors) {
  const messages = errors.map(formatIngestionError).filter(Boolean)

  if (messages.length === 0) {
    return 'Le traitement automatique n’a pas pu parser les fichiers déposés.'
  }

  const [firstMessage] = messages
  const remainingCount = messages.length - 1

  if (remainingCount === 0) {
    return `Erreur de parsing : ${firstMessage}`
  }

  return `Erreurs de parsing : ${firstMessage} (+${remainingCount} autre${remainingCount > 1 ? 's' : ''})`
}

function hasImportableSeries(data) {
  return Array.isArray(data?.series) && data.series.length > 0
}

export function serializeDeclarationProcessingPoint(point) {
  return {
    pointId: point.id,
    name: point.name,
    codeBSS: point.codeBSS || undefined,
    sourceId: point.sourceId || undefined,
    flowType: point.flowType ?? 'PRELEVEMENT'
  }
}

async function markDeclarationIngestionFailed({
  declaration,
  errors,
  serviceAccountId
}) {
  const message = buildIngestionErrorMessage(errors)
  let source

  await prisma.$transaction(async tx => {
    await lockActiveDeclaration(tx, declaration.id)
    const existingSource = await tx.source.findUnique({
      where: {declarationId: declaration.id},
      select: {
        id: true,
        metadata: true
      }
    })

    const metadata = {
      ...(existingSource ? getObjectMetadata(existingSource.metadata) : {}),
      declarationType: declaration.type,
      fileCount: declaration.files.length,
      processingError: message,
      parsingErrors: errors
    }

    source = existingSource
      ? await tx.source.update({
        where: {id: existingSource.id},
        data: {
          type: 'DECLARATION',
          status: 'FAILED',
          globalInstructionStatus: 'TO_INSTRUCT',
          metadata
        }
      })
      : await tx.source.create({
        data: {
          type: 'DECLARATION',
          status: 'FAILED',
          globalInstructionStatus: 'TO_INSTRUCT',
          declarationId: declaration.id,
          metadata
        }
      })

    await markDeclarationProcessingFailed({
      declarationId: declaration.id,
      error: new Error(message),
      metadata: {
        serviceAccountId,
        sourceId: source.id,
        imported: false,
        phase: 'parse-output',
        parsingErrors: errors
      },
      client: tx
    })

    await refreshSourceDeclarantsLastDeclarationAt(source.id, {client: tx})
  })

  return {
    message,
    source
  }
}

export async function getDeclarationProcessingContextHandler(req, res) {
  if (!req.serviceAccount?.id) {
    throw createHttpError(401, 'Compte de service non authentifié')
  }

  const {declarationId} = req.params
  const statusOnly = req.query?.statusOnly === 'true'

  if (!declarationId) {
    throw createHttpError(400, 'declarationId requis')
  }

  const declaration = await prisma.declaration.findFirst({
    where: getDeclarationWhereFromIdentifier(declarationId),
    include: {
      collectionResponse: {select: {id: true}},
      files: !statusOnly
    }
  })

  if (!declaration) {
    throw createHttpError(404, 'Déclaration introuvable')
  }

  const allowed = await canServiceAccountAccessDeclarant(
    req.serviceAccount.id,
    declaration.declarantUserId
  )

  if (!allowed) {
    throw createHttpError(
      403,
      'Ce compte de service ne peut pas traiter cette déclaration'
    )
  }

  assertDeclarationActive(declaration)
  if (declaration.collectionResponse) {
    throw createHttpError(409, 'Cette déclaration appartient à une campagne et ne peut pas être retraitée.')
  }

  // A file download may fail during withdrawal. This read-only check issues no link or processing event.
  if (statusOnly) return res.status(204).end()

  const storage = createStorageClient(DECLARATIONS_BUCKET)

  const declarationTypesByCode = await getDeclarationTypesByCodes([declaration.type])
  const declarationType = declarationTypesByCode.get(declaration.type) ?? null

  const externalRecord = NATIVE_DECLARATION_TYPES.has(declaration.type)
    ? await prisma.externalDeclarationRecord.findUnique({where: {declarationId: declaration.id}, select: {files: true}}) : null
  const sourceFileIds = new Map((externalRecord?.files ?? []).map(file => [file.storageKey, file.sourceFileId]))
  const declarant = await prisma.declarant.findUnique({
    where: {
      userId: declaration.declarantUserId
    },
    select: {
      declarantRole: true
    }
  })

  const pointAccessWhere = declarant?.declarantRole === 'COLLECTEUR'
    ? {
      OR: [
        {
          declarants: {
            some: {
              declarantUserId: declaration.declarantUserId
            }
          }
        },
        {
          declarants: {
            some: {
              collecteurs: {
                some: {
                  collecteurUserId: declaration.declarantUserId
                }
              }
            }
          }
        }
      ]
    }
    : {
      declarants: {
        some: {
          declarantUserId: declaration.declarantUserId
        }
      }
    }

  const points = await prisma.pointPrelevement.findMany({
    where: {
      deletedAt: null,
      ...pointAccessWhere
    },
    select: {
      id: true,
      name: true,
      codeBSS: true,
      sourceId: true,
      flowType: true
    },
    orderBy: {
      name: 'asc'
    }
  })

  const files = await prisma.$transaction(async tx => {
    await markDeclarationProcessingStarted({client: tx, declarationId: declaration.id,
      metadata: {serviceAccountId: req.serviceAccount.id, phase: 'processing-context'}})
    return Promise.all(declaration.files.map(async file => ({
      id: file.id,
      ...(sourceFileIds.get(file.storageKey) ? {sourceFileId: sourceFileIds.get(file.storageKey)} : {}),
      type: file.type,
      filename: file.filename,
      url: await storage.getPresignedUrl(file.storageKey)
    })))
  })

  res.status(200).json({
    success: true,
    data: {
      id: declaration.id,
      code: declaration.code,
      type: declaration.type,
      declarationType,
      declarantUserId: declaration.declarantUserId,
      autoValidationEnabled: declaration.autoValidationEnabled,
      files,
      points: points.map(serializeDeclarationProcessingPoint)
    }
  })
}

export async function ingestDeclarationSeriesHandler(req, res) {
  if (!req.serviceAccount?.id) {
    throw createHttpError(401, 'Compte de service non authentifié')
  }

  const {declarationId} = req.params

  if (!declarationId) {
    throw createHttpError(400, 'declarationId requis')
  }

  const declaration = await prisma.declaration.findFirst({
    where: getDeclarationWhereFromIdentifier(declarationId),
    select: {
      id: true,
      withdrawnAt: true,
      processingStatus: true,
      collectionResponse: {select: {id: true}},
      declarantUserId: true,
      type: true,
      files: {
        select: {
          id: true
        }
      }
    }
  })

  if (!declaration) {
    throw createHttpError(404, 'Déclaration introuvable')
  }

  const allowed = await canServiceAccountAccessDeclarant(
    req.serviceAccount.id,
    declaration.declarantUserId
  )

  if (!allowed) {
    throw createHttpError(
      403,
      'Ce compte de service ne peut pas ingérer cette déclaration'
    )
  }

  assertDeclarationActive(declaration)
  if (declaration.collectionResponse) {
    throw createHttpError(409, 'Cette déclaration appartient à une campagne et ne peut pas être retraitée.')
  }

  const {data, errors = []} = req.body
  const ingestionErrors = Array.isArray(errors) ? errors : []

  const requestedConflictPolicy = data?.conflictPolicy
  if (typeof requestedConflictPolicy !== 'string' || requestedConflictPolicy.trim().length === 0) {
    throw createHttpError(
      400,
      `data.conflictPolicy est requis. Valeurs autorisées: ${CHUNK_VALUE_CONFLICT_POLICIES.join(', ')}`
    )
  }

  const normalizedConflictPolicy = normalizeConflictPolicy(requestedConflictPolicy)
  if (normalizedConflictPolicy === null) {
    throw createHttpError(
      400,
      `data.conflictPolicy invalide. Valeurs autorisées: ${CHUNK_VALUE_CONFLICT_POLICIES.join(', ')}`
    )
  }

  if (!hasImportableSeries(data) && !NATIVE_DECLARATION_TYPES.has(declaration.type)) {
    const failure = await markDeclarationIngestionFailed({
      declaration,
      errors: ingestionErrors,
      serviceAccountId: req.serviceAccount.id
    })

    return res.status(200).json({
      success: true,
      data: {
        sourceId: failure.source.id,
        imported: false,
        error: failure.message
      }
    })
  }

  const result = await ingestDeclarationSeries({
    declarationId: declaration.id,
    data: {
      ...data,
      conflictPolicy: normalizedConflictPolicy
    },
    errors: ingestionErrors,
    processingMetadata: {serviceAccountId: req.serviceAccount.id},
    logger: createLogger()
  })

  res.status(200).json({
    success: true,
    data: result
  })
}
