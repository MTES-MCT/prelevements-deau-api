import {Prisma} from '@prisma/client'
import {withdrawnSourceHistory} from './declaration-history.js'
import {prisma} from '../../db/prisma.js'
import createStorageClient from '../util/s3.js'
import {DECLARATIONS_BUCKET} from '../handlers/declarations.js'
import {withDeclarationDownload} from './declaration-files.js'
import {decorateDeclarationsWithDeclarationTypes} from '../models/declaration-type.js'
import {getCoordsByPointIds} from '../models/point-prelevement.js'
import {
  canChangeChunkPointAssociation,
  decorateChunkPointAssociation
} from './chunk-point-associations.js'
import {getEffectiveDeclarantZoneLinks} from './zone-permissions.js'
import {getMeterChunkAccessWhere, getVisibleTelemetryChunksWhere, hydrateMeterSourcePeriods, scopeMeterSource} from './telemetry-source-access.js'
import {meterBusinessDateBoundary} from './meter-core.js'
import {scopeNativeSource, isNativeSource} from './native-source-access.js'
import {withNativeParameters} from './native-list-parameters.js'
import {decorateNativeFiles} from './native-file-descriptions.js'
import {NON_NATIVE_CHUNK_WHERE} from '../util/native-temporal.js'
import {loadSourceChunkValues} from './source-chunk-values.js'
import {loadQuickReadingHistory} from './quick-reading-history.js'

function reviewWhere({hasAnomalies, provenance, verificationStatuses}) {
  const filters = []
  if (verificationStatuses?.length) filters.push({declaration: {is: {verificationStatus: {in: verificationStatuses}}}})
  if (hasAnomalies) filters.push({metadata: {path: ['hasAnomalies'], equals: true}})
  if (provenance === 'DN') filters.push({metadata: {path: ['provenance'], equals: 'DN'}})
  if (provenance === 'PE') filters.push({OR: [{metadata: {path: ['provenance'], equals: Prisma.AnyNull}}, {NOT: {metadata: {path: ['provenance'], equals: 'DN'}}}]})
  return filters.length ? {AND: filters} : {}
}

function sourceStatusWhere(statuses) {
  if (!statuses?.length) return {}
  const active = statuses.filter(status => status !== 'WITHDRAWN')
  const conditions = []
  if (active.length) conditions.push({
    globalInstructionStatus: {in: active},
    OR: [{declarationId: null}, {declaration: {is: {withdrawnAt: null}}}]
  })
  if (statuses.includes('WITHDRAWN')) conditions.push({declaration: {is: {withdrawnAt: {not: null}}}})
  return conditions.length === 1 ? conditions[0] : {OR: conditions}
}

function sourceTypeWhere(types) {
  if (types === undefined) {
    return {}
  }

  if (types.length === 0) {
    return {id: {in: []}}
  }

  const declarationDataSourceTypes = types.filter(type => type !== 'API')
  const or = []

  if (declarationDataSourceTypes.length > 0) {
    or.push({
      declaration: {
        is: {
          dataSourceType: {
            in: declarationDataSourceTypes
          }
        }
      }
    })
  }

  if (types.includes('API')) {
    or.push({
      OR: [
        {type: 'API'},
        {
          declaration: {
            is: {
              dataSourceType: 'API'
            }
          }
        }
      ]
    })
  }

  return or.length > 0 ? {OR: or} : {}
}

export function visibleSourceWhere() {
  return {
    NOT: {
      type: 'API',
      status: 'COMPLETED',
      chunks: {
        none: {}
      }
    }
  }
}

function getSourceListInclude(chunkWhere) {
  return {
    declaration: {
      include: {
        files: {
          select: {
            id: true,
            type: true,
            filename: true,
            createdAt: true
          }
        },
        declarant: {
          include: {
            user: true
          }
        },
        createdByDeclarant: {
          include: {
            user: true
          }
        }
      }
    },
    chunks: {
      ...(chunkWhere ? {where: chunkWhere} : {}),
      include: {
        preleveur: {include: {user: true}},
        exploitation: {select: {id: true, countingCode: true}},
        pointPrelevement: {
          include: {
            declarants: {
              include: {
                declarant: {
                  include: {
                    user: true
                  }
                }
              }
            }
          }
        }
      }
    },
    _count: {
      select: {
        chunks: true
      }
    }
  }
}

const SOURCE_SUMMARY_DECLARANT_SELECT = {
  userId: true,
  socialReason: true,
  declarantType: true,
  civility: true,
  user: {select: {id: true, firstName: true, lastName: true}}
}

// Opt-in list projection. Keep chunk metadata and identities until METER dates,
// beneficiary links and totals have been recomputed from the visible chunks.
function getSourceSummarySelect(chunkWhere) {
  return {
    id: true,
    type: true,
    status: true,
    globalInstructionStatus: true,
    metadata: true,
    createdAt: true,
    declaration: {select: {
      id: true, code: true, type: true, dataSourceType: true,
      createdAt: true, processingStatus: true, verificationStatus: true, withdrawnAt: true,
      declarantUserId: true, createdByDeclarantUserId: true,
      declarant: {select: SOURCE_SUMMARY_DECLARANT_SELECT},
      createdByDeclarant: {select: SOURCE_SUMMARY_DECLARANT_SELECT}
    }},
    chunks: {
      ...(chunkWhere ? {where: chunkWhere} : {}),
      select: {
        id: true, seriesKey: true, calculationStrategy: true, instructionStatus: true,
        pointPrelevementId: true, pointPrelevementName: true,
        preleveurUserId: true, exploitationId: true, flowType: true,
        minDate: true, maxDate: true, metadata: true,
        exploitation: {select: {id: true, countingCode: true}},
        preleveur: {select: SOURCE_SUMMARY_DECLARANT_SELECT},
        pointPrelevement: {select: {
          id: true, name: true, otherNames: true, usageName: true, flowType: true,
          declarants: {select: {
            declarantUserId: true,
            declarant: {select: SOURCE_SUMMARY_DECLARANT_SELECT}
          }}
        }}
      }
    },
    _count: {select: {chunks: true}}
  }
}

function getSourceListProjection(view, chunkWhere) {
  return view === 'summary'
    ? {select: getSourceSummarySelect(chunkWhere)}
    : {include: getSourceListInclude(chunkWhere)}
}

function getPointPrelevementWithDeclarantsInclude() {
  return {
    include: {
      declarants: {
        include: {
          declarant: {
            include: {
              user: true
            }
          }
        }
      }
    }
  }
}

function chunkPeriodWhere({startDate, endDate, meterChunkWhere = {}} = {}) {
  if (!startDate && !endDate) return {}
  return {OR: [
    {calculationStrategy: {not: 'METER'},
      ...(startDate ? {maxDate: {gte: startDate}} : {}),
      ...(endDate ? {minDate: {lte: endDate}} : {})},
    {calculationStrategy: 'METER', ...meterChunkWhere, chunkValues: {some: {
      ...(startDate ? {periodEnd: {gt: meterBusinessDateBoundary(startDate)}} : {}),
      ...(endDate ? {periodStart: {lt: meterBusinessDateBoundary(endDate, true)}} : {})
    }}}
  ]}
}

function sourceChunkWhere({pointIds, startDate, endDate, meterChunkWhere} = {}) {
  const chunkWhere = {
    ...(pointIds ? {pointPrelevementId: {in: pointIds}} : {}),
    ...chunkPeriodWhere({startDate, endDate, meterChunkWhere})
  }

  return Object.keys(chunkWhere).length > 0
    ? {
      chunks: {
        some: chunkWhere
      }
    }
    : {}
}

export function instructorSourceScopeWhere({
  declarantUserIds = [],
  pointIds = []
} = {}) {
  const scopes = []

  if (pointIds.length > 0) {
    scopes.push({
      chunks: {
        some: {pointPrelevementId: {in: pointIds}}
      }
    })
  }

  if (declarantUserIds.length > 0) {
    scopes.push({
      declaration: {
        is: {
          OR: [
            {declarantUserId: {in: declarantUserIds}},
            {createdByDeclarantUserId: {in: declarantUserIds}}
          ]
        }
      }
    })
  }

  return scopes.length > 0 ? {OR: scopes} : {id: {in: []}}
}

function pointsToAssociateWhere(pointsToAssociate) {
  return pointsToAssociate
    ? {
      chunks: {
        some: {
          pointPrelevementId: null
        }
      }
    }
    : {}
}

function andWhere(conditions) {
  const filteredConditions = conditions.filter(condition => Object.keys(condition).length > 0)
  return filteredConditions.length > 0 ? {AND: filteredConditions} : {}
}

function declarationSearchWhere({declarant, dossierNumber, meterChunkWhere = {}} = {}) {
  const where = {}

  if (dossierNumber) {
    where.code = {
      contains: dossierNumber,
      mode: 'insensitive'
    }
  }

  if (declarant) {
    where.declarant = {
      OR: [
        {socialReason: {contains: declarant, mode: 'insensitive'}},
        {siret: {contains: declarant, mode: 'insensitive'}},
        {
          user: {
            OR: [
              {firstName: {contains: declarant, mode: 'insensitive'}},
              {lastName: {contains: declarant, mode: 'insensitive'}},
              {email: {contains: declarant, mode: 'insensitive'}}
            ]
          }
        }
      ]
    }
  }

  if (declarant && !dossierNumber) {
    return {OR: [
      {declaration: {is: where}},
      {chunks: {some: {calculationStrategy: 'METER', ...meterChunkWhere, preleveur: where.declarant}}}
    ]}
  }

  return Object.keys(where).length > 0 ? {declaration: {is: where}} : {}
}

function paginatedSourcesPayload({items, page, pageSize, total}) {
  return {
    items,
    pagination: {
      page,
      pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / pageSize))
    }
  }
}

async function decorateSourcesWithDeclarationTypes(sources, {client = prisma} = {}) {
  sources = await hydrateMeterSourcePeriods(sources, {client})
  const declarationsWithTypes = await decorateDeclarationsWithDeclarationTypes(
    sources.map(source => source.declaration).filter(Boolean)
  )

  const declarationsWithTypesById = new Map(
    declarationsWithTypes.map(declaration => [declaration.id, declaration])
  )

  return sources.map(scopeMeterSource).map(source => {
    const declaration = declarationsWithTypesById.get(source.declaration?.id) ?? source.declaration
    if (declaration?.withdrawnAt) return withdrawnSourceHistory({...source, declaration}, {includeFileNames: false})
    return scopeNativeSource({...source, declaration})
  })
}

export function getSourceChunkMutationCapabilities(chunk, {canInstruct = false, canReconcile = false} = {}) {
  if (chunk.metadata?.collectionResponseId || (chunk.calculationStrategy && chunk.calculationStrategy !== 'GENERIC')) {
    return {canInstruct: false, canReconcile: false}
  }

  return {canInstruct, canReconcile: canChangeChunkPointAssociation(chunk) && canReconcile}
}

async function decorateSourceDetail(source, {
  canInstructChunk,
  canReconcileChunk = canInstructChunk,
  canDownloadFiles = true,
  readablePointIds,
  client = prisma
}) {
  if (!source) {
    return null
  }

  if (source.declaration?.withdrawnAt) {
    const event = canDownloadFiles ? await client.declarationProcessingEvent.findFirst({
      where: {declarationId: source.declaration.id, status: 'WITHDRAWN'},
      select: {status: true, createdAt: true, metadata: true}
    }) : null
    return withdrawnSourceHistory({...source, declaration: {...source.declaration, processingEvents: event ? [event] : []}})
  }

  source = scopeNativeSource(scopeMeterSource(source))
  // Coordinates follow the already-authorized chunks, not reconciliation rights.
  const pointIds = [...new Set(source.chunks.map(chunk => chunk.pointPrelevement?.id).filter(Boolean))]
  const coordinatesByPointId = await getCoordsByPointIds(pointIds, {client})

  const storage = canDownloadFiles && source.declaration?.files?.length > 0
    ? createStorageClient(DECLARATIONS_BUCKET)
    : null

  if (source.declaration) {
    source.declaration.files = canDownloadFiles
      ? await Promise.all(
        source.declaration.files.map(file => withDeclarationDownload(storage, file))
      )
      : []

    const [declarationWithType] = await decorateDeclarationsWithDeclarationTypes([source.declaration])
    source.declaration = declarationWithType
    await decorateNativeFiles(client, source, source.declaration)
    source = withNativeParameters(source, source.declaration, {readablePointIds})
  }

  const conflictsByChunkId = await getValidatedChunkConflictsForChunks(source.chunks.filter(chunk => !chunk.metadata?.nativeTemporal))

  return {
    ...source,
    chunks: source.chunks.map(chunk => ({
      ...decorateChunkPointAssociation(chunk),
      ...(chunk.pointPrelevement ? {pointPrelevement: {
        ...chunk.pointPrelevement,
        coordinates: coordinatesByPointId.get(chunk.pointPrelevement.id) ?? null
      }} : {}),
      ...getSourceChunkMutationCapabilities(chunk, {canInstruct: canInstructChunk(chunk) && (!isNativeSource(source) || source.status === 'COMPLETED'), canReconcile: canReconcileChunk(chunk) && (!isNativeSource(source) || source.status === 'COMPLETED')}),
      validationConflicts: conflictsByChunkId[chunk.id] ?? [],
      hasValidationConflicts: (conflictsByChunkId[chunk.id] ?? []).length > 0
    }))
  }
}

export async function getAccessiblePointPrelevementIdsForInstructor(
  zoneIds = [],
  {client = prisma} = {}
) {
  if (!Array.isArray(zoneIds) || zoneIds.length === 0) {
    return []
  }

  const pointZones = await client.pointPrelevementZone.findMany({
    where: {
      zoneId: {in: zoneIds}
    },
    select: {
      pointPrelevementId: true
    },
    distinct: ['pointPrelevementId']
  })

  return pointZones.map(item => item.pointPrelevementId)
}

export async function getAccessiblePointPrelevementIdsSetForInstructor(
  zoneIds = [],
  {client = prisma} = {}
) {
  const pointIds = await getAccessiblePointPrelevementIdsForInstructor(
    zoneIds,
    {client}
  )
  return new Set(pointIds)
}

async function getAccessibleDeclarantUserIdsForInstructor(
  zoneIds = [],
  {client = prisma} = {}
) {
  if (!Array.isArray(zoneIds) || zoneIds.length === 0) {
    return []
  }

  const links = await getEffectiveDeclarantZoneLinks({client, zoneIds})
  return [...new Set(links.map(link => link.declarantUserId).filter(Boolean))]
}

export async function listSourcesForInstructor({
  declarant,
  dossierNumber,
  endDate,
  page = 1,
  pageSize = 25,
  pointsToAssociate,
  startDate,
  statuses,
  verificationStatuses,
  types,
  hasAnomalies,
  provenance,
  view,
  zoneIds
} = {}, {client = prisma} = {}) {
  const [pointIds, declarantUserIds] = await Promise.all([
    getAccessiblePointPrelevementIdsForInstructor(zoneIds, {client}),
    getAccessibleDeclarantUserIdsForInstructor(zoneIds, {client})
  ])

  const where = andWhere([
    sourceStatusWhere(statuses), sourceTypeWhere(types),
    reviewWhere({hasAnomalies, provenance, verificationStatuses}),
    declarationSearchWhere({declarant, dossierNumber,
      meterChunkWhere: getMeterChunkAccessWhere({user: {role: 'INSTRUCTOR'}, pointIds})}),
    instructorSourceScopeWhere({declarantUserIds, pointIds}), visibleSourceWhere(),
    sourceChunkWhere({startDate, endDate,
      meterChunkWhere: getMeterChunkAccessWhere({user: {role: 'INSTRUCTOR'}, pointIds})}), pointsToAssociateWhere(pointsToAssociate)
  ])

  const [total, sources] = await Promise.all([
    client.source.count({where}),
    client.source.findMany({
      where,
      skip: (page - 1) * pageSize,
      take: pageSize,
      orderBy: {
        createdAt: 'desc'
      },
      ...getSourceListProjection(view, {AND: [getVisibleTelemetryChunksWhere({user: {role: 'INSTRUCTOR'}, pointIds}),
        {OR: [NON_NATIVE_CHUNK_WHERE, {pointPrelevementId: null}, {pointPrelevementId: {in: pointIds}}]}]})
    })
  ])

  // Count values only for the page's visible chunks, after permission filters.
  await loadSourceChunkValues(sources, {client, summary: view === 'summary', readablePointIds: new Set(pointIds)})

  return paginatedSourcesPayload({
    items: await decorateSourcesWithDeclarationTypes(sources, {client}),
    page,
    pageSize,
    total
  })
}

export async function listSourcesForAdmin({
  declarant,
  dossierNumber,
  endDate,
  page = 1,
  pageSize = 25,
  pointsToAssociate,
  startDate,
  statuses,
  verificationStatuses,
  types,
  hasAnomalies,
  provenance,
  view
} = {}, {client = prisma} = {}) {
  const where = andWhere([
    sourceStatusWhere(statuses), sourceTypeWhere(types),
    reviewWhere({hasAnomalies, provenance, verificationStatuses}),
    declarationSearchWhere({declarant, dossierNumber}), visibleSourceWhere(),
    sourceChunkWhere({startDate, endDate}), pointsToAssociateWhere(pointsToAssociate)
  ])

  const [total, sources] = await Promise.all([
    client.source.count({where}),
    client.source.findMany({
      where,
      skip: (page - 1) * pageSize,
      take: pageSize,
      orderBy: {
        createdAt: 'desc'
      },
      ...getSourceListProjection(view)
    })
  ])

  await loadSourceChunkValues(sources, {client, summary: view === 'summary'})

  return paginatedSourcesPayload({
    items: await decorateSourcesWithDeclarationTypes(sources, {client}),
    page,
    pageSize,
    total
  })
}

function rangesOverlap(aMinDate, aMaxDate, bMinDate, bMaxDate) {
  return aMinDate <= bMaxDate && aMaxDate >= bMinDate
}

/**
 * Retourne, pour chaque chunk fourni, la liste des chunks déjà VALIDATED
 * qui ont :
 * - le même pointPrelevementId
 * - le même préleveur métier
 * - un chevauchement de dates
 *
 * Le chunk lui-même est exclu de ses propres conflits.
 */
function getChunkPreleveurConflictKey(chunk) {
  return chunk.preleveurUserId ?? chunk.source?.declaration?.declarantUserId ?? null
}

export async function getValidatedChunkConflictsForChunks(chunks, db = prisma) {
  const candidateChunks = chunks.filter(
    chunk =>
      chunk.calculationStrategy !== 'METER'
      && chunk.pointPrelevementId
      && chunk.minDate
      && chunk.maxDate
      && getChunkPreleveurConflictKey(chunk)
  )

  const conflictsByChunkId = Object.fromEntries(chunks.map(chunk => [chunk.id, []]))

  if (candidateChunks.length === 0) {
    return conflictsByChunkId
  }

  const pointIds = [...new Set(candidateChunks.map(chunk => chunk.pointPrelevementId))]
  const preleveurUserIds = [
    ...new Set(candidateChunks.map(getChunkPreleveurConflictKey))
  ]

  const globalMinDate = new Date(
    Math.min(...candidateChunks.map(chunk => new Date(chunk.minDate).getTime()))
  )
  const globalMaxDate = new Date(
    Math.max(...candidateChunks.map(chunk => new Date(chunk.maxDate).getTime()))
  )

  const validatedChunks = await db.chunk.findMany({
    where: {
      instructionStatus: 'VALIDATED',
      pointPrelevementId: {
        in: pointIds
      },
      minDate: {
        lte: globalMaxDate
      },
      maxDate: {
        gte: globalMinDate
      },
      OR: [
        {
          preleveurUserId: {
            in: preleveurUserIds
          }
        },
        {
          preleveurUserId: null,
          source: {
            declaration: {
              declarantUserId: {
                in: preleveurUserIds
              }
            }
          }
        }
      ]
    },
    select: {
      id: true,
      sourceId: true,
      pointPrelevementId: true,
      exploitationId: true,
      preleveurUserId: true,
      minDate: true,
      maxDate: true,
      pointPrelevement: {
        select: {
          id: true,
          name: true
        }
      },
      source: {
        select: {
          declaration: {
            select: {
              declarantUserId: true
            }
          }
        }
      }
    }
  })

  for (const chunk of candidateChunks) {
    const chunkPreleveurUserId = getChunkPreleveurConflictKey(chunk)

    const conflicts = validatedChunks
      .filter(validatedChunk => {
        if (validatedChunk.id === chunk.id) {
          return false
        }

        if (validatedChunk.pointPrelevementId !== chunk.pointPrelevementId) {
          return false
        }

        if (getChunkPreleveurConflictKey(validatedChunk) !== chunkPreleveurUserId) {
          return false
        }

        if (chunk.exploitationId && validatedChunk.exploitationId
          && chunk.exploitationId !== validatedChunk.exploitationId) {
          return false
        }

        return rangesOverlap(
          new Date(chunk.minDate),
          new Date(chunk.maxDate),
          new Date(validatedChunk.minDate),
          new Date(validatedChunk.maxDate)
        )
      })
      .map(conflict => ({
        sourceId: conflict.sourceId,
        chunkId: conflict.id,
        pointPrelevementId: conflict.pointPrelevementId,
        exploitationId: conflict.exploitationId ?? null,
        declarantUserId: getChunkPreleveurConflictKey(conflict),
        minDate: conflict.minDate,
        maxDate: conflict.maxDate,
        pointPrelevement: conflict.pointPrelevement
      }))

    conflictsByChunkId[chunk.id] = conflicts
  }

  return conflictsByChunkId
}

export async function getSourceForInstructor(sourceId, {
  readZoneIds = [],
  instructZoneIds = [],
  reconcileZoneIds = [],
  canInstructUnmatched = false,
  canReconcileUnmatched = false,
  canDownloadFiles = false
} = {}, {client = prisma, accessOnly = false} = {}) {
  const [
    pointIdsSet,
    instructPointIdsSet,
    reconcilePointIdsSet,
    declarantUserIds
  ] = await Promise.all([
    getAccessiblePointPrelevementIdsSetForInstructor(readZoneIds, {client}),
    getAccessiblePointPrelevementIdsSetForInstructor(instructZoneIds, {client}),
    getAccessiblePointPrelevementIdsSetForInstructor(reconcileZoneIds, {client}),
    getAccessibleDeclarantUserIdsForInstructor(readZoneIds, {client})
  ])
  const readPointIds = [...pointIdsSet]
  const readableSourceWhere = instructorSourceScopeWhere({declarantUserIds, pointIds: readPointIds})
  const sourceQuery = {
    where: {
      id: sourceId,
      ...visibleSourceWhere(),
      ...readableSourceWhere
    },
    include: {
      _count: {select: {chunks: true}},
      declaration: {
        include: {
          files: true,
          declarant: {
            include: {
              user: true
            }
          },
          createdByDeclarant: {
            include: {
              user: true
            }
          }
        }
      },
      chunks: {
        where: getVisibleTelemetryChunksWhere({user: {role: 'INSTRUCTOR'}, pointIds: readPointIds}),
        orderBy: [{minDate: 'asc'}, {createdAt: 'asc'}],
        include: {
          pointPrelevement: getPointPrelevementWithDeclarantsInclude(),
          exploitation: {select: {id: true, countingCode: true}},
          preleveur: {
            include: {
              user: true
            }
          },
          usage: true,
          instructedByInstructor: {
            include: {
              user: {
                select: {
                  lastName: true,
                  firstName: true
                }
              }
            }
          },
          source: {
            select: {
              id: true,
              declaration: {
                select: {
                  declarantUserId: true
                }
              }
            }
          }
        }
      }
    }
  }
  const source = await client.source.findFirst(accessOnly ? {
    where: sourceQuery.where,
    select: {
      id: true,
      metadata: true,
      declaration: {select: {type: true}},
      chunks: {
        where: sourceQuery.include.chunks.where,
        select: {id: true, pointPrelevementId: true}
      }
    }
  } : sourceQuery)

  if (isNativeSource(source)) source.chunks = source.chunks.filter(chunk => chunk.pointPrelevementId === null || pointIdsSet.has(chunk.pointPrelevementId))
  if (accessOnly) return source ? {id: source.id, chunks: source.chunks.map(({id}) => ({id}))} : null
  await loadSourceChunkValues([source], {client, includeLegacyValues: true})

  await loadQuickReadingHistory(source, {client, readableSourceWhere, readablePointIds: pointIdsSet})
  return decorateSourceDetail(
    source,
    {
      canInstructChunk: chunk => chunk.pointPrelevementId === null
        ? canInstructUnmatched
        : instructPointIdsSet.has(chunk.pointPrelevementId),
      canReconcileChunk: chunk => chunk.pointPrelevementId === null
        ? canReconcileUnmatched
        : reconcilePointIdsSet.has(chunk.pointPrelevementId),
      canDownloadFiles,
      readablePointIds: pointIdsSet,
      client
    }
  )
}

export async function getSourceForAdmin(sourceId, {client = prisma, accessOnly = false} = {}) {
  const where = {id: sourceId, ...visibleSourceWhere()}
  if (accessOnly) return client.source.findFirst({where, select: {id: true, chunks: {select: {id: true}}}})
  const source = await client.source.findFirst({
    where,
    include: {
      declaration: {
        include: {
          files: true,
          declarant: {
            include: {
              user: true
            }
          },
          createdByDeclarant: {
            include: {
              user: true
            }
          }
        }
      },
      chunks: {
        orderBy: [{minDate: 'asc'}, {createdAt: 'asc'}],
        include: {
          pointPrelevement: getPointPrelevementWithDeclarantsInclude(),
          exploitation: {select: {id: true, countingCode: true}},
          preleveur: {
            include: {
              user: true
            }
          },
          usage: true,
          instructedByInstructor: {
            include: {
              user: {
                select: {
                  lastName: true,
                  firstName: true
                }
              }
            }
          },
          source: {
            select: {
              id: true,
              declaration: {
                select: {
                  declarantUserId: true
                }
              }
            }
          }
        }
      }
    }
  })

  await loadSourceChunkValues([source], {client, includeLegacyValues: true})
  await loadQuickReadingHistory(source, {client, readableSourceWhere: visibleSourceWhere()})
  return decorateSourceDetail(source, {
    canInstructChunk: () => true,
    canReconcileChunk: () => true,
    client
  })
}
