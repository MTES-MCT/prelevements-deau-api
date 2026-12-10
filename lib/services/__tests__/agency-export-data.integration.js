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

async function makeLink(client, meter, key, share = '100') {
  const zoneId = randomUUID()
  await client.$executeRaw`INSERT INTO "Zone" (id,code,type,name,coordinates,"createdAt","updatedAt")
    VALUES (${zoneId}::uuid, ${zoneId}, 'SAGE', 'Zone annuelle fictive',
      ST_Multi(ST_GeomFromText('POLYGON((0 0,0 1,1 1,1 0,0 0))',4326)), CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`
  const debtorNumber = `T-${key}`
  const owner = await client.user.create({data: {role: 'DECLARANT', firstName: 'Fictif', lastName: key,
    declarant: {create: {preleveurType: 'IRRIGANT', siret: '00000000000000',
      externalReferences: {create: {provider: 'epidropt', scope: 'epidropt', kind: 'DECLARANT', externalId: debtorNumber}}
    }}}})
  const point = await client.pointPrelevement.create({data: {name: key, flowType: 'PRELEVEMENT', waterBodyType: 'SUPERFICIELLE',
    waterAgencyInternalIdentifier: key, zones: {create: {zoneId}}}})
  const usage = await client.sandreWaterUse.create({data: {code: key.slice(0, 8), label: 'Usage fictif', kind: 'USAGE'}})
  const exploitation = await client.declarantPointPrelevement.create({data: {
    declarantUserId: owner.id, pointPrelevementId: point.id, usageId: usage.id, countingCode: key}})
  const mapping = await client.meterAllocation.create({data: {
    sourceId: key, provider: 'fixture', scope: 'annual', compteurId: meter.id, exploitationId: exploitation.id,
    versions: {create: {version: 1, enabled: share !== null, startDate: new Date('2023-01-01Z'),
      percentage: share, metadata: {allocationSnapshotValidated: true}}}}, include: {versions: true}})
  await client.$executeRaw`INSERT INTO "AnnualAgencyReference"
    ("zoneId",year,"debtorNumber","dossierNumber","countingCode","pointCode","serialNumber","meterType","flatRate",shared)
    VALUES (${zoneId}::uuid,2026,${debtorNumber},'000FILE',${key},${key},${meter.serialNumber},'volumetric',false,${share !== '100'})`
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
    t.deepEqual(rows.compteurs[0].dossierNumbers, ['000FILE', '001FILE'])
    t.deepEqual(rows.preleveurs[0].dossierNumbers, ['000FILE', '001FILE'])
    t.deepEqual(rows.points[0].meterIds, [meter.id])
    const previous = await get(2025)
    t.is(previous.compteurs[0].startIndex, null)
    t.is(previous.compteurs[0].volume, null)
    t.deepEqual(previous.compteurs[0].dossierNumbers, [])
    await receipt(client, meter, link, '2026-05-31', '1400')
    await client.$executeRaw`UPDATE "Chunk" SET metadata = metadata || '{"campaignMeterChangeBlocked":true}'
      WHERE "compteurId" = ${meter.id}::uuid AND metadata->>'readingDate'='2026-05-31'`
    t.is((await get(2026)).compteurs[0].volume, null)
    await client.$executeRaw`UPDATE "AnnualAgencyReference" SET "meterType" = 'non-volumetric' WHERE "zoneId"=${zoneId}::uuid`
    t.deepEqual(await get(2026), {compteurs: [], preleveurs: [], points: []})
  })
})

async function publishedInterval(client, meter, links) {
  const key = randomUUID()
  const first = meterBusinessDateBoundary('2025-11-01')
  const last = meterBusinessDateBoundary('2026-10-31')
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
  const start = await observe(first, '100')
  const end = await observe(last, '200')
  const source = await client.source.create({data: {type: 'API', status: 'COMPLETED', globalInstructionStatus: 'VALIDATED'}})
  const publication = await client.meterPublication.create({data: {publicationKey: key, compteurId: meter.id, streamId: stream.id,
    startRevisionId: start.id, endRevisionId: end.id, periodStart: first, periodEnd: last, physicalVolume: 100,
    inScopeVolume: 100, outOfScopeVolume: 0, allocationSnapshot: links.map(link => ({key: link.key, percentage: link.share, inScope: true})),
    sourceId: source.id}})
  for (const link of links) {
    // eslint-disable-next-line no-await-in-loop
    const chunk = await client.chunk.create({data: {sourceId: source.id, exploitationId: link.exploitation.id,
      compteurId: meter.id, pointPrelevementId: link.point.id, preleveurUserId: link.owner.id, usageId: link.usage.id,
      instructionStatus: 'AUTOMATICALLY_VALIDATED', calculationStrategy: 'METER', minDate: first, maxDate: last,
      chunkValues: {create: {metricTypeCode: 'volume', unit: 'm³', frequency: 'irregular', valueKind: 'COMPUTED',
        periodStart: first, periodEnd: last, value: link.share}}}, include: {chunkValues: true}})
    // eslint-disable-next-line no-await-in-loop
    await client.meterVolumeContribution.create({data: {publicationId: publication.id, chunkValueId: chunk.chunkValues[0].id,
      allocationVersionId: link.version.id, volume: link.share}})
  }
  return end
}

integration('les bénéficiaires et les index physiques hors périmètre restent masqués et la publication est comptée une fois', async t => {
  await withRollback(async client => {
    const meter = await client.compteur.create({data: {serialNumber: randomUUID()}})
    const own = await makeLink(client, meter, randomUUID(), '40')
    const other = await makeLink(client, meter, randomUUID(), '60')
    const currentEnd = await publishedInterval(client, meter, [own, other])
    await receipt(client, meter, own, '2025-11-01', '100')
    await receipt(client, meter, own, '2026-10-31', '200')
    const get = zoneIds => getAgencyExportRows({client, year: 2026, zoneIds})
    const partial = await get([own.zoneId])
    t.is(partial.compteurs[0].shared, true)
    t.is(partial.compteurs[0].volume, 40)
    t.is(partial.compteurs[0].startIndex, null)
    t.is(partial.compteurs[0].endIndex, null)
    t.false(JSON.stringify(partial).includes(other.key))
    const both = await get([own.zoneId, other.zoneId])
    t.is(both.compteurs.length, 1)
    t.is(both.compteurs[0].volume, 100)
    t.is(both.compteurs[0].startIndex, 100)
    t.is(both.compteurs[0].endIndex, 200)
    t.true(both.compteurs[0].allocationKey.some(entry => entry.includes(other.debtorNumber) && entry.includes('60 %')))
    const replacement = await client.meterReadingRevision.create({data: {readingId: currentEnd.readingId,
      streamId: currentEnd.streamId, ingestionId: currentEnd.ingestionId, payloadHash: randomUUID(), mode: 'LIVE',
      admissible: false, raw: {}, reason: 'ISSUE'}})
    await client.meterReading.update({where: {id: currentEnd.readingId}, data: {currentRevisionId: replacement.id}})
    t.is((await get([own.zoneId, other.zoneId])).compteurs[0].volume, null)
  })
})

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
