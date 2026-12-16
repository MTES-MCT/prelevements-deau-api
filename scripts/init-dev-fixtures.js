
import '../lib/config/env.js'
import {prisma} from '../db/prisma.js'
import {randomUUID} from 'node:crypto'
import {LEGACY_ZONE_ADMIN_PERMISSIONS} from '../lib/constants/zone-permissions.js'
import {allowTemplateDeclarationTypeForDeclarant} from '../lib/models/declaration-type.js'
import {getWaterUseByCode} from '../lib/services/sandre-water-uses.js'
import {syncDeclarantZonesFromPoint} from '../lib/services/zone-permissions.js'
import {findUniqueExploitationBySourceOrPeriod} from '../lib/services/exploitation-periods.js'

const usersToCreate = [
  {
    email: 'declarant@declarant.fr',
    firstName: 'Jean',
    lastName: 'DÉCLARANT',
    role: 'DECLARANT'
  },
  {
    email: 'instructor@instructor.fr',
    firstName: 'Alice',
    lastName: 'INSTRUCTRICE',
    role: 'INSTRUCTOR'
  }
]

async function upsertFixtureExploitation({sourceId, declarantUserId, pointPrelevementId, usageId}) {
  const existing = await findUniqueExploitationBySourceOrPeriod({
    client: prisma,
    sourceId,
    declarantUserId,
    pointPrelevementId,
    operationalOnly: true,
    select: {id: true}
  })

  if (existing) {
    return prisma.declarantPointPrelevement.update({
      where: {id: existing.id},
      data: {sourceId}
    })
  }

  return prisma.declarantPointPrelevement.create({
    data: {
      declarantUserId,
      pointPrelevementId,
      usageId,
      sourceId
    }
  })
}

async function main() {
  const declarantUser = await prisma.user.upsert({
    where: {email: usersToCreate[0].email},
    create: {
      id: randomUUID(),
      ...usersToCreate[0],
      declarant: {create: {preleveurType: 'AUTRE'}}
    },
    update: {
      ...usersToCreate[0],
      declarant: {
        upsert: {create: {preleveurType: 'AUTRE'}, update: {}}
      }
    },
    include: {declarant: true}
  })

  await allowTemplateDeclarationTypeForDeclarant(declarantUser.declarant.userId)

  const instructorUser = await prisma.user.upsert({
    where: {email: usersToCreate[1].email},
    create: {
      id: randomUUID(),
      ...usersToCreate[1],
      instructor: {create: {}}
    },
    update: {
      ...usersToCreate[1],
      instructor: {
        upsert: {create: {}, update: {}}
      }
    },
    include: {instructor: true}
  })

  const zone1 = await prisma.zone.findFirstOrThrow({
    where: {
      code: 'sage-SAGE06025',
      type: 'SAGE'
    }
  })

  const point1 = await prisma.pointPrelevement.findUniqueOrThrow({
    where: {name: '38-1314'}
  })

  const point2 = await prisma.pointPrelevement.findUniqueOrThrow({
    where: {name: '26-2485'}
  })
  const unknownWaterUse = await getWaterUseByCode('0', {rootOnly: true})

  await prisma.instructorZone.upsert({
    where: {
      instructorUserId_zoneId: {
        instructorUserId: instructorUser.instructor.userId,
        zoneId: zone1.id
      }
    },
    create: {
      instructorUserId: instructorUser.instructor.userId,
      zoneId: zone1.id,
      startDate: new Date('2024-01-01'),
      isAdmin: true,
      permissions: {
        createMany: {
          data: LEGACY_ZONE_ADMIN_PERMISSIONS.map(permission => ({permission}))
        }
      }
    },
    update: {
      startDate: new Date('2024-01-01'),
      isAdmin: true,
      permissions: {
        deleteMany: {},
        createMany: {
          data: LEGACY_ZONE_ADMIN_PERMISSIONS.map(permission => ({permission}))
        }
      }
    }
  })

  await upsertFixtureExploitation({
    sourceId: 'dev-fixture:exploitation:surface',
    declarantUserId: declarantUser.declarant.userId,
    pointPrelevementId: point1.id,
    usageId: unknownWaterUse.id
  })
  await syncDeclarantZonesFromPoint({
    declarantUserIds: [declarantUser.declarant.userId],
    pointPrelevementId: point1.id,
    source: 'EXPLOITATION'
  })

  await upsertFixtureExploitation({
    sourceId: 'dev-fixture:exploitation:groundwater',
    declarantUserId: declarantUser.declarant.userId,
    pointPrelevementId: point2.id,
    usageId: unknownWaterUse.id
  })
  await syncDeclarantZonesFromPoint({
    declarantUserIds: [declarantUser.declarant.userId],
    pointPrelevementId: point2.id,
    source: 'EXPLOITATION'
  })
}

await main().finally(() => prisma.$disconnect())
