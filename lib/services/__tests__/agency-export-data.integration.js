import {randomUUID} from 'node:crypto'
import process from 'node:process'
import test from 'ava'
import {prisma} from '../../../db/prisma.js'
import {requireDisposableDatabase} from '../../util/test-helpers/disposable-database.js'
import {getAgencyExportRows} from '../agency-export-data.js'
import {meterBusinessDateBoundary} from '../meter-core.js'
import {computeInstantPeriodEnd} from '../../util/temporal-discretization.js'

const integration = process.env.METER_INTEGRATION_TESTS === '1' ? test.serial : test.skip
test.before(() => { if (process.env.METER_INTEGRATION_TESTS === '1') requireDisposableDatabase() })
test.after.always(async () => {
  await prisma.$disconnect()
  await globalThis.pgPool?.end()
})

async function withRollback(run) {
  const rollback = new Error('ROLLBACK_AGENCY_SAMPLE')
  try {
    await prisma.$transaction(async client => {
      await run(client)
      throw rollback
    }, {timeout: 30000})
  } catch (error) {
    if (error !== rollback) throw error
  }
}

async function makeLink(client, meter, key, share = '100', {
  startDate = new Date('2023-01-01Z'), endDate = null, allocationUsageId = null, samePointAs
} = {}) {
  const zoneId = samePointAs?.zoneId ?? randomUUID()
  if (!samePointAs) await client.$executeRaw`INSERT INTO "Zone" (id,code,type,name,coordinates,"createdAt","updatedAt")
    VALUES (${zoneId}::uuid, ${zoneId}, 'SAGE', 'Zone annuelle fictive',
      ST_Multi(ST_GeomFromText('POLYGON((0 0,0 1,1 1,1 0,0 0))',4326)), CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`
  const debtorNumber = `T-${key}`
  const owner = await client.user.create({data: {role: 'DECLARANT', firstName: 'Fictif', lastName: key,
    declarant: {create: {preleveurType: 'IRRIGANT', siret: '00000000000000',
      externalReferences: {create: {provider: 'epidropt', scope: 'epidropt', kind: 'DECLARANT', externalId: debtorNumber}}
    }}}})
  const point = samePointAs?.point ?? await client.pointPrelevement.create({data: {name: key, flowType: 'PRELEVEMENT', waterBodyType: 'SUPERFICIELLE',
    waterAgencyInternalIdentifier: key, zones: {create: {zoneId}}}})
  const usage = await client.sandreWaterUse.create({data: {code: key.slice(0, 8), label: 'Usage fictif', kind: 'USAGE'}})
  const exploitation = await client.declarantPointPrelevement.create({data: {
    declarantUserId: owner.id, pointPrelevementId: point.id, usageId: usage.id, countingCode: key}})
  const mapping = await client.meterAllocation.create({data: {
    sourceId: key, provider: 'fixture', scope: 'annual', compteurId: meter.id, exploitationId: exploitation.id,
    versions: {create: {version: 1, enabled: share !== null, startDate, endDate, usageId: allocationUsageId,
      percentage: share, metadata: {allocationSnapshotValidated: true}}}}, include: {versions: true}})
  await client.$executeRaw`INSERT INTO "AnnualAgencyReference"
    ("zoneId",year,"debtorNumber","dossierNumber","countingCode","pointCode","serialNumber","meterType","flatRate",shared)
    VALUES (${zoneId}::uuid,2026,${debtorNumber},'000FILE',${key},${point.waterAgencyInternalIdentifier},${meter.serialNumber},'volumetric',false,${share !== '100'})`
  return {zoneId, key, debtorNumber, exploitation, point, owner, usage, version: mapping.versions[0], share}
}

async function receipt(client, meter, link, day, value) {
  const date = new Date(`${day}T00:00:00Z`)
  await client.declaration.create({data: {
    code: randomUUID().slice(0, 6), declarantUserId: link.owner.id, type: 'quick-declaration', dataSourceType: 'MANUAL',
    waterWithdrawalType: 'unknown', processingStatus: 'COMPLETED', source: {create: {type: 'DECLARATION', status: 'COMPLETED',
      globalInstructionStatus: 'VALIDATED', chunks: {create: {compteurId: meter.id, pointPrelevementId: link.point.id,
        preleveurUserId: link.owner.id, exploitationId: link.exploitation.id, usageId: link.usage.id,
        minDate: date, maxDate: date, calculationStrategy: 'GENERIC', instructionStatus: 'VALIDATED',
        metadata: {readingDate: day, measurementType: 'INDEX'}, chunkValues: {create: {
          metricTypeCode: 'index', frequency: 'instant', unit: 'm³', value, periodStart: date, periodEnd: computeInstantPeriodEnd(date)
        }}}}}}
  }})
}

integration('le classeur annuel conserve les deux dossiers du compteur, les références texte et les valeurs manquantes', async t => {
  await withRollback(async client => {
    const meter = await client.compteur.create({data: {serialNumber: randomUUID()}})
    const link = await makeLink(client, meter, randomUUID())
    const {zoneId, key, debtorNumber} = link
    await client.$executeRaw`INSERT INTO "AnnualAgencyReference"
      ("zoneId",year,"debtorNumber","dossierNumber","countingCode","pointCode","serialNumber","meterType","flatRate",shared)
      VALUES (${zoneId}::uuid,2026,${debtorNumber},'001FILE',${key},${key},${meter.serialNumber},'volumetric',false,false)`
    await receipt(client, meter, link, '2025-11-01', '1000')
    await receipt(client, meter, link, '2026-10-31', '1500')
    const get = year => getAgencyExportRows({client, year, zoneIds: [zoneId]})
    const rows = await get(2026)
    t.is(rows.compteurs.length, 1)
    t.is(rows.compteurs[0].volume, 500)
    t.is(rows.compteurs[0].startSource, 'Saisie manuelle')
    t.is(rows.compteurs[0].endSource, 'Saisie manuelle')
    t.is(rows.compteurs[0].shortRemark, null)
    t.deepEqual(rows.compteurs[0].dossierNumbers, ['000FILE', '001FILE'])
    t.deepEqual(rows.preleveurs[0].dossierNumbers, ['000FILE', '001FILE'])
    t.deepEqual(rows.points[0].meterIds, [meter.id])
    t.deepEqual(rows.points[0].countingCodes, [key])
    t.is(rows.points[0].coordinateSystem, null)
    t.is(rows.points[0].x, null)
    t.is(rows.points[0].y, null)
    t.deepEqual(rows.compteurs[0].sirets, ['00000000000000'])
    const previous = await get(2025)
    t.is(previous.compteurs[0].startIndex, null)
    t.is(previous.compteurs[0].volume, null)
    t.deepEqual(previous.compteurs[0].dossierNumbers, [])
    await receipt(client, meter, link, '2026-05-31', '1400')
    await client.$executeRaw`UPDATE "Chunk" SET metadata = metadata || '{"campaignMeterChangeBlocked":true}'
      WHERE "compteurId" = ${meter.id}::uuid AND metadata->>'readingDate'='2026-05-31'`
    const blocked = (await get(2026)).compteurs[0]
    t.is(blocked.volume, null)
    t.is(blocked.changeReason, null)
    t.is(blocked.shortRemark, null)
    await client.$executeRaw`UPDATE "AnnualAgencyReference" SET "meterType" = 'non-volumetric' WHERE "zoneId"=${zoneId}::uuid`
    t.deepEqual(await get(2026), {compteurs: [], preleveurs: [], points: []})
  })
})

async function publishedIntervals(client, meter, links, instants = [
  meterBusinessDateBoundary('2025-11-01'), meterBusinessDateBoundary('2026-10-31')
]) {
  const key = randomUUID()
  const first = instants[0]
  const last = instants.at(-1)
  const stream = await client.meterStream.create({data: {provider: 'test', scope: key, externalId: key, compteurId: meter.id}})
  const ingestion = await client.meterIngestion.create({data: {provider: 'test', scope: key, batchId: key,
    mode: 'LIVE', fetchedAt: last, windowStart: first, windowEnd: last, payloadHash: key, rawPayload: []}})
  async function observe(date, value) {
    const reading = await client.meterReading.create({data: {compteurId: meter.id, observedAt: date, currentMode: 'LIVE', lastFetchedAt: last}})
    const revision = await client.meterReadingRevision.create({data: {readingId: reading.id, streamId: stream.id,
      ingestionId: ingestion.id, mode: 'LIVE', index: value, admissible: true, payloadHash: randomUUID(), raw: {}}})
    await client.meterReading.update({where: {id: reading.id}, data: {currentRevisionId: revision.id}})
    return revision
  }
  const revisions = await Promise.all(instants.map((instant, i) => observe(instant, (i + 1) * 100)))
  async function publish(end, i) {
    const start = revisions[i]
    const periodStart = instants[i]
    const periodEnd = instants[i + 1]
    const source = await client.source.create({data: {type: 'API', status: 'COMPLETED', globalInstructionStatus: 'VALIDATED'}})
    const publication = await client.meterPublication.create({data: {publicationKey: randomUUID(), compteurId: meter.id, streamId: stream.id,
      startRevisionId: start.id, endRevisionId: end.id, periodStart, periodEnd, physicalVolume: 100,
      inScopeVolume: 100, outOfScopeVolume: 0, allocationSnapshot: links.map(link => ({key: link.key, percentage: link.share, inScope: true})),
      sourceId: source.id}})
    for (const link of links) {
      // eslint-disable-next-line no-await-in-loop
      const chunk = await client.chunk.create({data: {sourceId: source.id, exploitationId: link.exploitation.id,
        compteurId: meter.id, pointPrelevementId: link.point.id, preleveurUserId: link.owner.id, usageId: link.usage.id,
        instructionStatus: 'AUTOMATICALLY_VALIDATED', calculationStrategy: 'METER', minDate: periodStart, maxDate: periodEnd,
        chunkValues: {create: {metricTypeCode: 'volume', unit: 'm³', frequency: 'irregular', valueKind: 'COMPUTED',
          periodStart, periodEnd, value: link.share}}}, include: {chunkValues: true}})
      // eslint-disable-next-line no-await-in-loop
      await client.meterVolumeContribution.create({data: {publicationId: publication.id, chunkValueId: chunk.chunkValues[0].id,
        allocationVersionId: link.version.id, volume: link.share}})
    }
  }
  await Promise.all(revisions.slice(1).map(publish))
  return revisions.at(-1)
}

integration('les bénéficiaires et les index physiques hors périmètre restent masqués et la publication est comptée une fois', async t => {
  await withRollback(async client => {
    const meter = await client.compteur.create({data: {serialNumber: randomUUID()}})
    const own = await makeLink(client, meter, randomUUID(), '40')
    const other = await makeLink(client, meter, randomUUID(), '60')
    await client.declarant.update({where: {userId: other.owner.id}, data: {siret: '00000000000001'}})
    const currentEnd = await publishedIntervals(client, meter, [own, other])
    await receipt(client, meter, own, '2025-11-01', '100')
    await receipt(client, meter, own, '2026-10-31', '200')
    const get = zoneIds => getAgencyExportRows({client, year: 2026, zoneIds})
    const partial = await get([own.zoneId])
    t.is(partial.compteurs[0].shared, true)
    t.is(partial.compteurs[0].volume, 40)
    t.is(partial.compteurs[0].startIndex, null)
    t.is(partial.compteurs[0].endIndex, null)
    t.deepEqual(partial.compteurs[0].allocations, [
      {countingCodes: [own.key], debtorNumber: own.debtorNumber, percentage: 40, startDate: '2025-11-01', endDate: '2026-10-31', validityEndDate: null}
    ])
    t.deepEqual(partial.compteurs[0].sirets, ['00000000000000'])
    t.false(JSON.stringify(partial).includes(other.key))
    const both = await get([own.zoneId, other.zoneId])
    t.is(both.compteurs.length, 1)
    t.is(both.compteurs[0].volume, 100)
    t.is(both.compteurs[0].startIndex, 100)
    t.is(both.compteurs[0].endIndex, 200)
    t.deepEqual(both.compteurs[0].sirets, ['00000000000000', '00000000000001'])
    t.deepEqual(both.points.find(row => row.id === own.point.id).countingCodes, [own.key])
    t.deepEqual(both.compteurs[0].allocations.find(row => row.debtorNumber === other.debtorNumber).countingCodes, [other.key])
    t.true(both.compteurs[0].allocations.some(entry => entry.debtorNumber === other.debtorNumber && entry.percentage === 60))
    const replacement = await client.meterReadingRevision.create({data: {readingId: currentEnd.readingId,
      streamId: currentEnd.streamId, ingestionId: currentEnd.ingestionId, payloadHash: randomUUID(), mode: 'LIVE',
      admissible: false, raw: {}, reason: 'ISSUE'}})
    await client.meterReading.update({where: {id: currentEnd.readingId}, data: {currentRevisionId: replacement.id}})
    t.is((await get([own.zoneId, other.zoneId])).compteurs[0].volume, null)
  })
})

integration('le filtre Agence protège les index partagés et conserve la part publiée sans la ramener à 100 %', async t => {
  await withRollback(async client => {
    const meter = await client.compteur.create({data: {serialNumber: randomUUID()}})
    const own = await makeLink(client, meter, randomUUID(), '40')
    const other = await makeLink(client, meter, randomUUID(), '60')
    const zoneIds = [own.zoneId, other.zoneId]
    await client.pointPrelevement.update({where: {id: other.point.id}, data: {waterAgencyInternalIdentifier: '   '}})
    await client.declarant.update({where: {userId: other.owner.id}, data: {siret: '00000000000001'}})
    await publishedIntervals(client, meter, [own, other])
    const full = await getAgencyExportRows({client, zoneIds, year: 2026})
    t.is(full.points.length, 2)
    t.is(full.compteurs[0].volume, 100)
    t.is(full.compteurs[0].startSource, 'Télérelève')
    await receipt(client, meter, other, '2026-10-31', '300')
    const filtered = await getAgencyExportRows({client, zoneIds, year: 2026, onlyWithAgencyPointId: true})
    t.deepEqual(filtered.points.map(point => point.id), [own.point.id])
    t.deepEqual(filtered.preleveurs.map(owner => owner.id), [own.owner.id])
    const [shared] = filtered.compteurs
    t.is(shared.shared, true)
    t.is(shared.volume, 40)
    t.deepEqual(shared.allocations.map(a => a.percentage), [40])
    t.deepEqual(shared.sirets, ['00000000000000'])
    t.is(shared.startIndex, null)
    t.is(shared.endIndex, null)
    t.is(shared.startSource, null)
    t.is(shared.endSource, null)
    t.is(shared.shortRemark, null)
    t.is(shared.changeReason, null)
    t.false(JSON.stringify(filtered).includes(other.key))
    await client.pointPrelevement.update({where: {id: own.point.id}, data: {waterAgencyInternalIdentifier: null}})
    t.deepEqual(await getAgencyExportRows({client, zoneIds, year: 2026, onlyWithAgencyPointId: true}),
      {points: [], compteurs: [], preleveurs: []})
  })
})

integration('un point regroupe les établissements et usages de ses seules exploitations de campagne', async t => {
  await withRollback(async client => {
    const meter = await client.compteur.create({data: {serialNumber: randomUUID()}})
    const parent = await client.sandreWaterUse.create({data: {code: randomUUID().slice(0, 8), kind: 'USAGE', label: 'Second usage'}})
    const sub = await client.sandreWaterUse.create({data: {code: randomUUID().slice(0, 8), kind: 'SUB_USAGE',
      parentId: parent.id, label: 'Sous-usage fictif'}})
    const first = await makeLink(client, meter, randomUUID(), '40')
    const second = await makeLink(client, meter, randomUUID(), '60', {samePointAs: first, allocationUsageId: sub.id})
    await client.declarant.update({where: {userId: second.owner.id}, data: {siret: '00000000000001'}})
    await client.$executeRaw`UPDATE "PointPrelevement" SET nature = 'COURS_EAU', "codeBSS" = '00BSS', "codeOPR" = '00OPR',
      coordinates = ST_SetSRID(ST_Point(3, 46.5), 4326) WHERE id = ${first.point.id}::uuid`
    const get = () => getAgencyExportRows({client, zoneIds: [first.zoneId], year: 2026, onlyWithAgencyPointId: true})
    const {points} = await get()
    t.is(points.length, 1)
    const [point] = points
    t.deepEqual(point.sirets, ['00000000000000', '00000000000001'])
    t.deepEqual(point.usages, ['Second usage', 'Usage fictif'])
    t.is(point.origin, 'Cours d’eau')
    t.is(point.codeBSS, '00BSS')
    t.is(point.codeOPR, '00OPR')
    t.is(point.coordinateSystem, 'Lambert-93 (m)')
    t.true(Math.abs(point.x - 700000) < 0.1)
    t.true(Math.abs(point.y - 6600000) < 0.1)
    await client.$executeRaw`UPDATE "PointPrelevement" SET "communeCode" = '97411',
      coordinates = ST_SetSRID(ST_Point(55.4, -20.9), 4326) WHERE id = ${first.point.id}::uuid`
    const [overseas] = (await get()).points
    t.is(overseas.coordinateSystem, 'WGS84 (°)')
    t.is(overseas.x, 55.4)
    t.is(overseas.y, -20.9)
  })
})

integration('une version postérieure prolonge la clé sans ajouter le futur bénéficiaire au classeur annuel', async t => {
  await withRollback(async client => {
    const meter = await client.compteur.create({data: {serialNumber: randomUUID()}})
    const renewal = meterBusinessDateBoundary('2026-11-01')
    const transfer = meterBusinessDateBoundary('2027-01-01')
    const current = await makeLink(client, meter, randomUUID(), '100', {endDate: renewal})
    const next = await makeLink(client, meter, randomUUID(), '100', {startDate: transfer})
    const zoneIds = [current.zoneId, next.zoneId]
    await client.annualAgencyReference.deleteMany({where: {zoneId: {in: zoneIds}}})
    await client.meterAllocationVersion.create({data: {allocationId: current.version.allocationId, version: 2,
      enabled: true, startDate: renewal, endDate: transfer, percentage: 100, metadata: {allocationSnapshotValidated: true}}})
    const rows = await getAgencyExportRows({client, year: 2026, zoneIds})
    t.deepEqual(rows.compteurs[0].allocations, [{countingCodes: [current.key], debtorNumber: current.debtorNumber, percentage: 100,
      startDate: '2025-11-01', endDate: '2026-10-31', validityEndDate: '2026-12-31'}])
    t.false(rows.compteurs[0].shared)
    t.deepEqual(rows.points.map(row => row.id), [current.point.id])
    t.deepEqual(rows.preleveurs.map(row => row.id), [current.owner.id])
    t.false(JSON.stringify(rows).includes(next.key))
    t.deepEqual(await getAgencyExportRows({client, year: 2026, zoneIds: [next.zoneId]}),
      {compteurs: [], preleveurs: [], points: []})
  })
})

integration('une clé qui débute après l’ouverture ne permet de voir que la clôture télérelevée couverte', async t => {
  await withRollback(async client => {
    const meter = await client.compteur.create({data: {serialNumber: randomUUID()}})
    const link = await makeLink(client, meter, randomUUID(), '100', {startDate: new Date('2026-01-01Z')})
    await client.annualAgencyReference.deleteMany({where: {zoneId: link.zoneId}})
    await publishedIntervals(client, meter, [link])
    const get = async () => (await getAgencyExportRows({client, year: 2026, zoneIds: [link.zoneId]})).compteurs[0]
    const partial = await get()
    t.is(partial.startIndex, null)
    t.is(partial.endIndex, 200)
    t.is(partial.volume, null)
    t.is(partial.startSource, null)
    t.is(partial.endSource, 'Télérelève')
    t.is(partial.shortRemark, null)
    t.regex(partial.remark, /Répartition inconnue à la date du relevé de début/)
    await receipt(client, meter, link, '2025-11-01', '100')
    const combined = await get()
    t.is(combined.startSource, 'Saisie manuelle')
    t.is(combined.volume, null)
    t.is(combined.shortRemark, 'Répartition incomplète sur la campagne')
  })
})

integration('une part de 60 % seule ne donne pas accès à l’index physique mais permet de restituer un relevé déclaré', async t => {
  await withRollback(async client => {
    const meter = await client.compteur.create({data: {serialNumber: randomUUID()}})
    const link = await makeLink(client, meter, randomUUID(), '60')
    await client.annualAgencyReference.deleteMany({where: {zoneId: link.zoneId}})
    await publishedIntervals(client, meter, [link])
    const get = async () => (await getAgencyExportRows({client, year: 2026, zoneIds: [link.zoneId]})).compteurs[0]
    t.is((await get()).endIndex, null)
    await receipt(client, meter, link, '2026-10-31', '200')
    const declared = await get()
    t.is(declared.endIndex, 200)
    t.is(declared.endSource, 'Saisie manuelle')
    t.is(declared.volume, null)
  })
})

for (const closingHour of ['00:00', '00:15']) {
  integration(`les bornes télérelevées suivent les journées de Paris avec un premier relevé de clôture à ${closingHour}`, async t => {
    await withRollback(async client => {
      const meter = await client.compteur.create({data: {serialNumber: randomUUID()}})
      const link = await makeLink(client, meter, randomUUID())
      const instants = [
        '2025-10-31T23:55:00+01:00',
        '2025-11-01T00:10:00+01:00',
        '2025-11-01T11:00:00+01:00',
        `2026-10-31T${closingHour}:00+01:00`,
        '2026-10-31T23:55:00+01:00',
        '2026-11-01T00:05:00+01:00'
      ].map(time => new Date(time))
      await publishedIntervals(client, meter, [link], instants)
      const get = async () => (await getAgencyExportRows({client, year: 2026, zoneIds: [link.zoneId]})).compteurs[0]
      const complete = await get()
      t.is(complete.startIndex, 200)
      t.is(complete.endIndex, 500)
      t.is(complete.volume, 300)

      await client.meterPublication.updateMany({where: {compteurId: meter.id, periodStart: instants[2]}, data: {active: false}})
      const interrupted = await get()
      t.is(interrupted.startIndex, 200)
      t.is(interrupted.endIndex, 500)
      t.is(interrupted.volume, null)
    })
  })
}

integration('un partage non renseigné permet de rendre les seuls index déclarés en m³, jusqu’à preuve d’un tiers ou conflit', async t => {
  await withRollback(async client => {
    const meter = await client.compteur.create({data: {serialNumber: randomUUID()}})
    const link = await makeLink(client, meter, randomUUID(), null)
    const {key, zoneId, debtorNumber} = link
    // Unknown percentage, historical SIRET reference only. The annual register
    // establishes the agency number without using a person's name as a key.
    await client.externalReference.updateMany({where: {declarantUserId: link.owner.id}, data: {externalId: 'siret:00000000000000'}})
    await client.$executeRaw`UPDATE "AnnualAgencyReference" SET shared = NULL, siret = '00000000000000' WHERE "zoneId"=${zoneId}::uuid`
    await receipt(client, meter, link, '2025-11-01', '1000')
    await receipt(client, meter, link, '2026-10-31', '1200')
    const get = () => getAgencyExportRows({client, year: 2026, zoneIds: [zoneId]})
    const ordinary = await get()
    t.deepEqual(ordinary.compteurs[0].debtorNumbers, [debtorNumber])
    t.is(ordinary.compteurs[0].shared, null)
    t.is(ordinary.compteurs[0].startIndex, 1000)
    t.is(ordinary.compteurs[0].volume, 200)
    t.regex(ordinary.compteurs[0].remark, /Partage à vérifier/)

    await client.$executeRaw`INSERT INTO "AnnualAgencyReference"
      ("zoneId",year,"debtorNumber","dossierNumber","countingCode","pointCode","serialNumber","meterType","flatRate")
      VALUES (${zoneId}::uuid,2026,'TIERS-SECRET','DOSSIER-SECRET',${key},${key},${meter.serialNumber},'volumetric',false)`
    const incomplete = await get()
    t.is(incomplete.compteurs[0].startIndex, null)
    t.is(incomplete.compteurs[0].endIndex, null)
    t.is(incomplete.compteurs[0].volume, null)
    t.false(JSON.stringify(incomplete).includes('SECRET'))
    await client.$executeRaw`DELETE FROM "AnnualAgencyReference" WHERE "zoneId"=${zoneId}::uuid AND "debtorNumber"='TIERS-SECRET'`
    await client.$executeRaw`UPDATE "AnnualAgencyReference" SET "serialNumber" = 'NUMERO-EN-CONFLIT' WHERE "zoneId"=${zoneId}::uuid`
    const mismatch = await get()
    t.is(mismatch.compteurs[0].startIndex, null)
    t.is(mismatch.compteurs[0].volume, null)
    t.regex(mismatch.compteurs[0].remark, /ambigu/)
  })
})

integration('les codes des exploitations restent visibles dans les seules zones sélectionnées, distincts des codes Agence', async t => {
  await withRollback(async client => {
    const meter = await client.compteur.create({data: {serialNumber: randomUUID()}})
    const a = await makeLink(client, meter, randomUUID())
    const b = await makeLink(client, meter, randomUUID())
    await client.declarantPointPrelevement.update({where: {id: a.exploitation.id}, data: {countingCode: '0001'}})
    await client.declarantPointPrelevement.update({where: {id: b.exploitation.id}, data: {countingCode: '0002'}})
    const get = async (year, zoneIds) => (await getAgencyExportRows({client, year, zoneIds})).compteurs[0]

    const withoutRegister = await get(2025, [a.zoneId, b.zoneId])
    t.deepEqual(withoutRegister.exploitationCountingCodes, ['0001', '0002'])
    t.deepEqual(withoutRegister.countingCodes, [])
    t.deepEqual(withoutRegister.dossierNumbers, [])

    const restricted = await get(2026, [a.zoneId])
    t.deepEqual(restricted.exploitationCountingCodes, ['0001'])
    t.deepEqual(restricted.countingCodes, [a.key])
    t.deepEqual(restricted.dossierNumbers, ['000FILE'])
  })
})

integration('un code AEAG explicite de la campagne Dropt exige un reçu publié et une concordance du compteur', async t => {
  await withRollback(async client => {
    const meter = await client.compteur.create({data: {serialNumber: randomUUID()}})
    const link = await makeLink(client, meter, randomUUID())
    const {zoneId} = link
    await receipt(client, meter, link, '2026-10-31', '100')
    const declaration = await client.declaration.findFirstOrThrow({where: {declarantUserId: link.owner.id}})
    const sourceId = 'dropt-epidropt:campaign:index-needs:2026-2027'
    const campaign = await client.collectionCampaign.create({data: {name: 'Collecte de test', sourceId,
      type: 'DROPT_INDEX_NEEDS_2026_2027', collecteurUserId: link.owner.id, createdByUserId: link.owner.id}})
    const submittedMeter = {compteurId: meter.id, serialNumber: meter.serialNumber, meterChanged: false}
    const prefillMetadata = {version: 1, sourceIndexDate: '2025-10-31', sourceSha256: 'a'.repeat(64), readingNeedsReview: true,
      countingRepair: {version: 1, countingOugc: link.key, countingAeag: '00042'}}
    const published = {publicationStatus: 'PUBLISHED', submittedData: {meters: [submittedMeter]}, prefillMetadata}
    const response = await client.collectionResponse.create({data: {campaignId: campaign.id, declarationId: declaration.id,
      exploitationId: link.exploitation.id, preleveurUserId: link.owner.id, firstSubmittedAt: new Date(), ...published}})
    const get = async (year = 2026) => (await getAgencyExportRows({client, year, zoneIds: [zoneId]})).compteurs[0]

    t.deepEqual((await get()).countingCodes, [link.key])
    await client.annualAgencyReference.updateMany({where: {zoneId}, data: {serialNumber: 'AUTRE-COMPTEUR'}})
    t.deepEqual((await get()).countingCodes, [])
    await client.annualAgencyReference.deleteMany({where: {zoneId}})
    const confirmed = await get()
    t.deepEqual(confirmed.countingCodes, ['00042'])
    t.deepEqual(confirmed.allocations[0].countingCodes, ['00042', link.key])
    t.deepEqual(confirmed.dossierNumbers, [])
    t.regex(confirmed.remark, /issu de la campagne Dropt/)
    t.deepEqual((await get(2025)).countingCodes, [])

    await client.collectionCampaign.update({where: {id: campaign.id}, data: {sourceId: 'autre-campagne'}})
    t.deepEqual((await get()).countingCodes, [])
    await client.collectionCampaign.update({where: {id: campaign.id}, data: {sourceId}})
    async function rejects(cause, change) {
      await client.collectionResponse.update({where: {id: response.id}, data: {...published, ...change}})
      t.deepEqual((await get()).countingCodes, [], cause)
    }
    await rejects('réponse en attente', {publicationStatus: 'PENDING_REVIEW'})
    await rejects('année différente', {prefillMetadata: {...prefillMetadata, sourceIndexDate: '2026-10-31'}})
    await rejects('autre exploitation', {prefillMetadata: {...prefillMetadata, countingRepair: {...prefillMetadata.countingRepair, countingOugc: 'autre'}}})
    await rejects('série différente', {submittedData: {meters: [{...submittedMeter, serialNumber: 'autre'}]}})
    const meterChangeReason = 'Remplacement par le compteur fictif 002.'
    await rejects('remplacement', {submittedData: {meters: [{...submittedMeter, meterChanged: true, meterChangeReason}]}})
    const changed = await get()
    t.is(changed.changeReason, meterChangeReason)
    t.is(changed.shortRemark, 'Changement de compteur signalé')
    t.is(changed.volume, null)
    await rejects('deux compteurs', {submittedData: {meters: [submittedMeter, {...submittedMeter, compteurId: randomUUID()}]}})

    await client.collectionResponse.update({where: {id: response.id}, data: published})
    await client.chunk.updateMany({where: {exploitationId: link.exploitation.id}, data: {exploitationId: null}})
    t.deepEqual((await get()).countingCodes, [])
  })
})

integration('la clôture OUGC datée ou issue du préremplissage initial complète uniquement un index absent du Dropt', async t => {
  await withRollback(async client => {
    const meter = await client.compteur.create({data: {serialNumber: randomUUID()}})
    const link = await makeLink(client, meter, randomUUID())
    const campaign = await client.collectionCampaign.create({data: {
      name: 'Collecte de test', sourceId: 'dropt-epidropt:campaign:index-needs:2026-2027',
      collecteurUserId: link.owner.id, createdByUserId: link.owner.id
    }})
    const proposed = {compteurId: meter.id, serialNumber: meter.serialNumber, offSeason: {indexStart: '1000'}}
    const metadata = {version: 1, sourceSha256: 'a'.repeat(64), rows: [2]}
    const response = await client.collectionResponse.create({data: {
      campaignId: campaign.id, exploitationId: link.exploitation.id, preleveurUserId: link.owner.id,
      prefillData: {meters: [proposed]}, prefillMetadata: metadata
    }})
    await receipt(client, meter, link, '2026-10-31', '1300')
    const get = async (year = 2026) => (await getAgencyExportRows({client, year, zoneIds: [link.zoneId]})).compteurs[0]
    const opening = await get()
    t.is(opening.startIndex, 1000)
    t.is(opening.startIndexDate, '2025-10-31')
    t.is(opening.startSource, 'Fichier OUGC')
    t.is(opening.endSource, 'Saisie manuelle')
    t.is(opening.volume, 300)
    t.is((await get(2025)).startIndex, null)
    const update = (prefillMetadata, meters = [proposed]) => client.collectionResponse.update({
      where: {id: response.id}, data: {prefillMetadata, prefillData: {meters}}
    })
    await update({...metadata, sourceIndexDate: '2025-10-31'})
    t.is((await get()).volume, 300)
    await update({...metadata, sourceIndexDate: '2025-10-30'})
    t.is((await get()).startIndex, null)
    await update({...metadata, readingNeedsReview: true})
    t.is((await get()).startIndex, null)
    await update({...metadata, sourceSha256: null})
    t.is((await get()).startIndex, null)
    await update(metadata, [{...proposed, serialNumber: 'autre'}])
    t.is((await get()).startIndex, null)
    await update(metadata, [proposed, {...proposed, offSeason: {indexStart: '900'}}])
    t.is((await get()).startIndex, null)
    await update(metadata)
    await receipt(client, meter, link, '2025-11-01', '1010')
    t.is((await get()).volume, 290)
    await client.chunk.updateMany({where: {compteurId: meter.id, minDate: new Date('2025-11-01T00:00:00Z')},
      data: {instructionStatus: 'REJECTED'}})
    t.is((await get()).startIndex, null)
  })
})
