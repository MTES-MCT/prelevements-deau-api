import createHttpError from 'http-errors'
import {randomUUID} from 'node:crypto'
import {prisma} from '../../db/prisma.js'
import {refreshVolumeMetadataForSourceIds} from '../services/volume-totals.js'
import {exploitationAtDateWhere} from '../services/exploitation-periods.js'
import {selectPointZones} from '../services/zone-resource-types.js'
import {getMeterTelemetryExploitationIds} from '../services/exploitation-telemetry.js'

export function activeWindowWhere(now = new Date(), {startNullable = true, endNullable = true} = {}) {
  return exploitationAtDateWhere(now, {
    startNullable,
    endNullable,
    operationalOnly: false
  })
}

export async function getCoordsByPointIds(ids, {client = prisma} = {}) {
  if (!ids?.length) {
    return new Map()
  }

  const rows = await client.$queryRaw`
    SELECT
      id,
      ST_AsGeoJSON(coordinates)::json AS coordinates
    FROM "PointPrelevement"
    WHERE id = ANY(${ids}::uuid[])
  `

  return new Map(rows.map(r => [r.id, r.coordinates]))
}

export async function decoratePointWithCoords(point, {client = prisma} = {}) {
  if (!point) {
    return null
  }

  const coordsById = await getCoordsByPointIds([point.id], {client})
  return {
    ...point,
    coordinates: coordsById.get(point.id) ?? null
  }
}

async function decoratePointsWithCoords(points, {client = prisma} = {}) {
  if (!points?.length) {
    return []
  }

  const coordsById = await getCoordsByPointIds(points.map(p => p.id), {client})
  return points.map(p => ({
    ...p,
    coordinates: coordsById.get(p.id) ?? null
  }))
}

function computeDeletionCondition(withDeleted) {
  return withDeleted ? {} : {deletedAt: null}
}

const POINT_MAP_SUMMARY_SELECT = Object.freeze({
  id: true,
  name: true,
  codeBSS: true,
  codeBNPE: true,
  codeBDLISA: true,
  codePTP: true,
  codeAIOT: true,
  codeBDCarthage: true,
  codeBDTopage: true,
  codeSISPEA: true,
  codeMESO: true,
  codeMEContinentalesBV: true,
  codeSISEAUX: true,
  codeINSEE: true,
  codeROE: true,
  otherNames: true,
  names: true,
  identifiers: true,
  communeName: true,
  usageName: true,
  collectionMode: true,
  flowType: true,
  waterBodyType: true,
  nature: true,
  withdrawalType: true,
  zones: {
    select: {
      zoneId: true,
      zone: {
        select: {
          id: true,
          code: true,
          name: true,
          type: true
        }
      }
    }
  },
  declarants: {
    select: {
      id: true,
      countingCode: true,
      declarantUserId: true,
      status: true,
      pointPrelevementNameAliases: true,
      usage: {
        select: {
          id: true,
          code: true,
          kind: true,
          parentId: true,
          label: true,
          color: true
        }
      },
      secondaryUsageLinks: {
        select: {
          usage: {
            select: {
              id: true,
              code: true,
              kind: true,
              parentId: true,
              label: true,
              color: true
            }
          }
        }
      },
      declarant: {
        select: {
          declarantRole: true,
          preleveurType: true,
          siret: true,
          socialReason: true,
          user: {
            select: {
              firstName: true,
              lastName: true,
              deletedAt: true
            }
          }
        }
      },
      collecteurs: {
        where: {
          collecteur: {
            user: {deletedAt: null}
          }
        },
        select: {collecteurUserId: true}
      },
      connectors: {
        select: {id: true}
      }
    }
  }
})

function getDeclarantMapRelationWhere(declarantUserId) {
  if (!declarantUserId) {
    return undefined
  }

  return {
    OR: [
      {declarantUserId},
      {collecteurs: {some: {collecteurUserId: declarantUserId}}}
    ]
  }
}

async function findPointMapSummaries(where, {
  client = prisma,
  declarantUserId
} = {}) {
  const declarantWhere = getDeclarantMapRelationWhere(declarantUserId)
  const points = await client.pointPrelevement.findMany({
    where,
    select: {
      ...POINT_MAP_SUMMARY_SELECT,
      declarants: {
        ...POINT_MAP_SUMMARY_SELECT.declarants,
        ...(declarantWhere ? {where: declarantWhere} : {})
      }
    },
    orderBy: {name: 'asc'}
  })

  const [decoratedPoints, meterTelemetryIds] = await Promise.all([
    decoratePointsWithCoords(points, {client}),
    getMeterTelemetryExploitationIds(points.flatMap(point => point.declarants.map(exploitation => exploitation.id)), {client})
  ])
  return decoratedPoints.map(point => ({
    ...point,
    declarants: point.declarants.map(exploitation => ({
      ...exploitation,
      hasMeterTelemetry: meterTelemetryIds.has(exploitation.id)
    }))
  }))
}

function splitPointPayload(point) {
  const {coordinates, ...data} = point
  return {data, coordinates}
}

function validateCoordinates(coordinates) {
  if (!coordinates) {
    return null
  }

  if (
    coordinates.type !== 'Point'
    || !Array.isArray(coordinates.coordinates)
    || coordinates.coordinates.length !== 2
  ) {
    throw createHttpError(400, 'Les coordonnées du point sont invalides.')
  }

  const [longitude, latitude] = coordinates.coordinates

  if (
    typeof longitude !== 'number'
    || typeof latitude !== 'number'
    || !Number.isFinite(longitude)
    || !Number.isFinite(latitude)
    || longitude < -180
    || longitude > 180
    || latitude < -90
    || latitude > 90
  ) {
    throw createHttpError(400, 'Les coordonnées du point sont invalides.')
  }

  return {longitude, latitude}
}

function jsonForSql(value, defaultValue) {
  return JSON.stringify(value ?? defaultValue)
}

export async function getZoneIdsForCoordinates(coordinates, {waterBodyType, client = prisma} = {}) {
  const parsedCoordinates = validateCoordinates(coordinates)

  if (!parsedCoordinates) {
    return []
  }

  const {longitude, latitude} = parsedCoordinates

  const zones = await client.$queryRaw`
    SELECT id, type, code, "managedResourceType"
    FROM "Zone"
    WHERE ST_Intersects(
      coordinates,
      ST_SetSRID(ST_MakePoint(${longitude}, ${latitude}), 4326)
    )
  `

  return selectPointZones(zones, waterBodyType).map(zone => zone.id)
}

async function setPointCoordinates(client, pointId, coordinates) {
  const parsedCoordinates = validateCoordinates(coordinates)

  if (!parsedCoordinates) {
    return
  }

  const {longitude, latitude} = parsedCoordinates

  await client.$executeRaw`
    UPDATE "PointPrelevement"
    SET coordinates = ST_SetSRID(ST_MakePoint(${longitude}, ${latitude}), 4326),
        "updatedAt" = clock_timestamp()
    WHERE id = ${pointId}::uuid
  `
}

async function syncPointExploitationZones(client, pointId, zoneIds) {
  if (zoneIds.length === 0) {
    return
  }

  const exploitations = await client.declarantPointPrelevement.findMany({
    where: {pointPrelevementId: pointId},
    select: {
      declarantUserId: true,
      collecteurs: {select: {collecteurUserId: true}}
    }
  })
  const declarantUserIds = [...new Set(exploitations.flatMap(exploitation => [
    exploitation.declarantUserId,
    ...exploitation.collecteurs.map(link => link.collecteurUserId)
  ]).filter(Boolean))]

  if (declarantUserIds.length === 0) {
    return
  }

  await client.declarantZone.createMany({
    data: declarantUserIds.flatMap(declarantUserId => zoneIds.map(zoneId => ({
      declarantUserId,
      zoneId,
      source: 'EXPLOITATION'
    }))),
    skipDuplicates: true
  })
}

export async function refreshPointPrelevementZones(client, pointId) {
  const point = await client.pointPrelevement.findUnique({where: {id: pointId}, select: {waterBodyType: true}})
  if (!point) throw createHttpError(404, 'Ce point de prélèvement est introuvable.')
  const candidates = await client.$queryRaw`
    SELECT z.id, z.type, z.code, z."managedResourceType"
    FROM "Zone" z
    JOIN "PointPrelevement" p
      ON p.id = ${pointId}::uuid
    WHERE ST_Intersects(z.coordinates, p.coordinates)
  `
  const zones = selectPointZones(candidates, point.waterBodyType)

  await client.pointPrelevementZone.deleteMany({
    where: {
      pointPrelevementId: pointId
    }
  })

  if (zones.length === 0) {
    return []
  }

  await client.pointPrelevementZone.createMany({
    data: zones.map(zone => ({
      pointPrelevementId: pointId,
      zoneId: zone.id
    })),
    skipDuplicates: true
  })

  const zoneIds = zones.map(zone => zone.id)
  await syncPointExploitationZones(client, pointId, zoneIds)

  return zoneIds
}

export async function refreshPointPrelevementZonesById(pointId) {
  return prisma.$transaction(async tx => {
    // Point creation and updates already hold this lock before reading the zone
    // contours. A standalone refresh must also serialize with territorial imports.
    await tx.$executeRaw`LOCK TABLE "PointPrelevement" IN ROW EXCLUSIVE MODE`
    return refreshPointPrelevementZones(tx, pointId)
  })
}

export function declarantPointAccessWhere(declarantUserId) {
  const directActiveWhere = {
    declarantUserId,
    ...exploitationAtDateWhere()
  }

  return {
    OR: [
      {
        declarants: {
          some: directActiveWhere
        }
      },
      {
        declarants: {
          some: {
            ...exploitationAtDateWhere(),
            collecteurs: {
              some: {collecteurUserId: declarantUserId}
            }
          }
        }
      }
    ]
  }
}

export async function getPointPrelevement(pointId, {client = prisma} = {}) {
  const point = await client.pointPrelevement.findUnique({
    where: {id: pointId},
    include: {
      declarants: true
    }
  })

  return decoratePointWithCoords(point, {client})
}

export async function getPointPrelevementByName(pointName) {
  const point = await prisma.pointPrelevement.findUnique({
    where: {name: pointName},
    include: {
      declarants: true
    }
  })

  return decoratePointWithCoords(point)
}

export async function getPointsPrelevement(includeDeleted = false) {
  const points = await prisma.pointPrelevement.findMany({
    where: {
      ...computeDeletionCondition(includeDeleted)
    },
    include: {
      zones: {
        include: {
          zone: true
        }
      },
      declarants: true
    },
    orderBy: {createdAt: 'desc'}
  })

  return decoratePointsWithCoords(points)
}

export async function getPointsPrelevementByInstructor(zoneIds = []) {
  if (zoneIds.length === 0) {
    return []
  }

  const points = await prisma.pointPrelevement.findMany({
    where: {
      deletedAt: null,
      zones: {
        some: {
          zoneId: {in: zoneIds}
        }
      }
    },
    include: {
      zones: {
        include: {
          zone: true
        }
      },
      declarants: true
    },
    orderBy: {createdAt: 'desc'}
  })

  const ids = points.map(p => p.id)
  if (ids.length === 0) {
    return []
  }

  const coordsById = await getCoordsByPointIds(ids)

  return points.map(p => ({
    ...p,
    coordinates: coordsById.get(p.id) ?? null
  }))
}

export async function getPointsPrelevementByDeclarant(declarantUserId) {
  const points = await prisma.pointPrelevement.findMany({
    where: {
      deletedAt: null,
      ...declarantPointAccessWhere(declarantUserId)
    },
    include: {
      zones: {include: {zone: true}},
      declarants: true
    },
    orderBy: {createdAt: 'desc'}
  })

  const ids = points.map(p => p.id)
  if (ids.length === 0) {
    return []
  }

  const coordsById = await getCoordsByPointIds(ids)

  return points.map(p => ({
    ...p,
    coordinates: coordsById.get(p.id) ?? null
  }))
}

export function getPointMapSummaries(includeDeleted = false, {client = prisma} = {}) {
  return findPointMapSummaries(computeDeletionCondition(includeDeleted), {client})
}

export function getPointMapSummariesByInstructor(zoneIds = []) {
  if (zoneIds.length === 0) {
    return []
  }

  return findPointMapSummaries({
    deletedAt: null,
    zones: {
      some: {
        zoneId: {in: zoneIds}
      }
    }
  })
}

export function getPointMapSummariesByDeclarant(declarantUserId) {
  return findPointMapSummaries(
    {
      deletedAt: null,
      ...declarantPointAccessWhere(declarantUserId)
    },
    {declarantUserId}
  )
}

export async function getPointsPrelevementOptions(includeDeleted = false) {
  return prisma.pointPrelevement.findMany({
    where: {
      ...computeDeletionCondition(includeDeleted)
    },
    select: {
      id: true,
      name: true,
      codeBSS: true,
      usageName: true,
      flowType: true
    },
    orderBy: {
      name: 'asc'
    }
  })
}

export async function getPointsPrelevementOptionsByInstructor(zoneIds = []) {
  if (zoneIds.length === 0) {
    return []
  }

  return prisma.pointPrelevement.findMany({
    where: {
      deletedAt: null,
      zones: {
        some: {
          zoneId: {in: zoneIds}
        }
      }
    },
    select: {
      id: true,
      name: true,
      codeBSS: true,
      usageName: true,
      flowType: true
    },
    orderBy: {
      name: 'asc'
    }
  })
}

export async function getPointsPrelevementOptionsByDeclarant(declarantUserId) {
  return prisma.pointPrelevement.findMany({
    where: {
      deletedAt: null,
      ...declarantPointAccessWhere(declarantUserId)
    },
    select: {
      id: true,
      name: true,
      codeBSS: true,
      usageName: true,
      flowType: true
    },
    orderBy: {
      name: 'asc'
    }
  })
}

export async function getPointsPrelevementByIds(pointIds, includeDeleted = false) {
  return prisma.pointPrelevement.findMany({
    where: {
      id: {in: pointIds},
      ...computeDeletionCondition(includeDeleted)
    },
    include: {
      declarants: true
    }
  })
}

export async function getPointInfoById(pointId) {
  return prisma.pointPrelevement.findUnique({
    where: {id: pointId},
    select: {
      id: true,
      name: true,
      sourceId: true
    }
  })
}

export async function insertPointPrelevement(point, {client = prisma} = {}) {
  const id = randomUUID()
  const {data, coordinates} = splitPointPayload(point)
  const parsedCoordinates = validateCoordinates(coordinates)

  if (!parsedCoordinates) {
    throw createHttpError(400, 'Les coordonnées du point sont obligatoires.')
  }

  const {longitude, latitude} = parsedCoordinates
  const serializedNames = jsonForSql(data.names, [])
  const serializedIdentifiers = jsonForSql(data.identifiers, {})

  const insert = async tx => {
    await tx.$executeRaw`
      INSERT INTO "PointPrelevement" (
        id,
        "createdAt",
        "updatedAt",
        name,
        "usageName",
        "waterBodyType",
        "flowType",
        "pointKind",
        "collectionMode",
        nature,
        "withdrawalType",
        "commissioningDate",
        "waterAgencyInternalIdentifier",
        "isReferencePoint",
        "isWaterBodyConnectedToStream",
        "isWaterBodyConnectedToGroundwater",
        "reservoirNominalVolume",
        "waterBodyIdentifier",
        coordinates,
        "sourceId",
        "codeEUMasseDEau",
        "codePTP",
        "codeOPR",
        "codeBDLISA",
        "codeBSS",
        "codeAIOT",
        "codeBDCarthage",
        "codeBDTopage",
        "codeSISPEA",
        "codeBNPE",
        "codeMESO",
        "codeMEContinentalesBV",
        "codeSISEAUX",
        "codeINSEE",
        "codeROE",
        "otherNames",
        names,
        identifiers,
        depth,
        "isZre",
        "isBiologicalReservoir",
        "streamName",
        "locationDescription",
        "geometryPrecision",
        comment,
        "internalComment",
        "communeCode",
        "communeName",
        watershed,
        "underWatershed",
        "resourceName",
        "managementUnit",
        "managementSubUnit",
        "aquiferName"
      )
      VALUES (
        ${id}::uuid,
        now(),
        now(),
        ${data.name},
        ${data.usageName ?? null},
        CAST(${data.waterBodyType ?? null} AS "WaterBodyType"),
        CAST(${data.flowType} AS "PointFlowType"),
        CAST(${data.pointKind ?? 'PHYSIQUE'} AS "PointKind"),
        CAST(${data.collectionMode ?? null} AS "PointCollectionMode"),
        CAST(${data.nature ?? null} AS "PointPrelevementNature"),
        CAST(${data.withdrawalType ?? null} AS "PrelevementType"),
        CAST(${data.commissioningDate ?? null} AS DATE),
        ${data.waterAgencyInternalIdentifier ?? null},
        ${data.isReferencePoint ?? null},
        ${data.isWaterBodyConnectedToStream ?? null},
        ${data.isWaterBodyConnectedToGroundwater ?? null},
        ${data.reservoirNominalVolume ?? null},
        ${data.waterBodyIdentifier ?? null},
        ST_SetSRID(ST_MakePoint(${longitude}, ${latitude}), 4326),
        ${data.sourceId ?? null},
        ${data.codeEUMasseDEau ?? null},
        ${data.codePTP ?? null},
        ${data.codeOPR ?? null},
        ${data.codeBDLISA ?? null},
        ${data.codeBSS ?? null},
        ${data.codeAIOT ?? null},
        ${data.codeBDCarthage ?? null},
        ${data.codeBDTopage ?? null},
        ${data.codeSISPEA ?? null},
        ${data.codeBNPE ?? null},
        ${data.codeMESO ?? null},
        ${data.codeMEContinentalesBV ?? null},
        ${data.codeSISEAUX ?? null},
        ${data.codeINSEE ?? null},
        ${data.codeROE ?? null},
        ${data.otherNames ?? null},
        ${serializedNames}::json,
        ${serializedIdentifiers}::json,
        ${data.depth ?? null},
        ${data.isZre ?? false},
        ${data.isBiologicalReservoir ?? false},
        ${data.streamName ?? null},
        ${data.locationDescription ?? null},
        ${data.geometryPrecision ?? null},
        ${data.comment ?? null},
        ${data.internalComment ?? null},
        ${data.communeCode ?? null},
        ${data.communeName ?? null},
        ${data.watershed ?? null},
        ${data.underWatershed ?? null},
        ${data.resourceName ?? null},
        ${data.managementUnit ?? null},
        ${data.managementSubUnit ?? null},
        ${data.aquiferName ?? null}
      )
    `

    await refreshPointPrelevementZones(tx, id)
  }

  if (client === prisma) await prisma.$transaction(insert)
  else await insert(client)

  return getPointPrelevement(id, {client})
}

export async function updatePointPrelevementById(pointId, changes, {client = prisma} = {}) {
  if (!changes || typeof changes !== 'object') {
    throw createHttpError(400, 'Les modifications doivent être un objet.')
  }

  const {data, coordinates} = splitPointPayload(changes)

  const update = async tx => {
    const existing = await tx.pointPrelevement.findFirst({
      where: {id: pointId, deletedAt: null},
      select: {id: true, flowType: true, waterBodyType: true}
    })

    if (!existing) {
      throw createHttpError(404, 'Ce point de prélèvement est introuvable.')
    }

    if (existing.waterBodyType === null && !data.waterBodyType && (
      (Object.hasOwn(data, 'nature') && data.nature !== 'AEP')
      || (Object.hasOwn(data, 'collectionMode') && data.collectionMode !== 'EXTERNAL')
    )) {
      throw createHttpError(400, 'Renseignez le milieu du point pour modifier son origine ou son mode de collecte.')
    }

    if (Object.keys(data).length > 0) {
      await tx.pointPrelevement.update({
        where: {id: pointId},
        data
      })
    }

    if (data.flowType && data.flowType !== existing.flowType) {
      const sourceIds = await tx.chunk.findMany({
        where: {pointPrelevementId: pointId},
        distinct: ['sourceId'],
        select: {sourceId: true}
      })

      await tx.chunk.updateMany({
        where: {pointPrelevementId: pointId},
        data: {flowType: data.flowType}
      })

      await refreshVolumeMetadataForSourceIds(
        sourceIds.map(source => source.sourceId),
        tx
      )
    }

    if (coordinates) {
      await setPointCoordinates(tx, pointId, coordinates)
    }

    // Descriptive changes must not erase exceptional territorial attachments.
    if (coordinates || Object.hasOwn(data, 'waterBodyType')) {
      await refreshPointPrelevementZones(tx, pointId)
    }
  }

  if (client === prisma) await prisma.$transaction(update)
  else await update(client)

  return getPointPrelevement(pointId, {client})
}

export async function deletePointPrelevementById(pointId) {
  const now = new Date()

  const {count} = await prisma.pointPrelevement.updateMany({
    where: {id: pointId, deletedAt: null},
    data: {
      deletedAt: now
    }
  })

  if (count === 0) {
    return null
  }

  return prisma.pointPrelevement.findUnique({where: {id: pointId}})
}
