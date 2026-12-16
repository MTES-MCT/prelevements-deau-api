import process from 'node:process'
import {randomUUID} from 'node:crypto'
import test from 'ava'
import {prisma} from '../../../db/prisma.js'
import {requireDisposableDatabase} from '../../util/test-helpers/disposable-database.js'
import {changeVerification, importDeclarationVerification, loadVerificationDetail, verificationAccess} from '../declaration-verification.js'
import {getAuthorizedCumulativeAggregation} from '../../handlers/series-aggregation.js'
import {listSourcesForAdmin} from '../instructor-sources.js'
import {ingestDeclarationSeries} from '../../declaration-importer/importer.js'
import {buildDeclarantDeclarationFeed} from '../../handlers/declaration-feed.js'
import {reconcileDeclarationConflicts} from '../declaration-conflicts.js'
import {normalizeExportFilters, queryExportRows, rowToExportObject} from '../data-exports.js'

const integration = process.env.METER_INTEGRATION_TESTS === '1' ? test.serial : test.skip
test.before(() => { if (process.env.METER_INTEGRATION_TESTS === '1') requireDisposableDatabase() })
test.after.always(async () => {
  await prisma.$disconnect()
  await globalThis.pgPool?.end()
})

async function fixture(operation) {
  const end = new Error('ROLLBACK_VERIFICATION_TEST')
  try {
    await prisma.$transaction(async tx => {
      const owner = await tx.user.create({data: {role: 'DECLARANT', declarant: {create: {declarantRole: 'PRELEVEUR', preleveurType: 'AUTRE'}}}})
      const user = await tx.user.create({data: {role: 'INSTRUCTOR', firstName: 'Agent', lastName: 'Synthétique', instructor: {create: {}}}})
      const create = async importSourceId => tx.declaration.create({data: {
        code: randomUUID().slice(0, 6), type: 'reunion_multi_param', dataSourceType: 'SPREADSHEET',
        waterWithdrawalType: 'unknown', processingStatus: 'COMPLETED', importSourceId,
        declarantUserId: owner.id, source: {create: {type: 'DECLARATION', status: 'COMPLETED'}}
      }, include: {source: true}})
      const zoneId = randomUUID()
      await tx.$executeRaw`INSERT INTO "Zone" (id,code,type,name,coordinates,"createdAt","updatedAt")
        VALUES (${zoneId}::uuid, ${zoneId}, 'SAGE', 'Territoire synthétique',
          ST_Multi(ST_GeomFromText('POLYGON((0 0,0 1,1 1,1 0,0 0))',4326)), CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`
      const link = await tx.instructorZone.create({data: {
        instructorUserId: user.id, zoneId, startDate: new Date('2020-01-01'),
        permissions: {create: {permission: 'declaration.detail.read'}}
      }})
      const grantWrite = () => tx.instructorZonePermission.create({data: {instructorZoneId: link.id, permission: 'declaration.instruct'}})
      const usage = await tx.sandreWaterUse.findFirstOrThrow({where: {code: '0'}})
      const addPoint = async (declaration, inScope) => {
        const point = await tx.pointPrelevement.create({data: {name: randomUUID(), waterBodyType: 'SOUTERRAIN', flowType: 'PRELEVEMENT',
          ...(inScope ? {zones: {create: {zoneId}}} : {})}})
        const start = new Date('2026-03-01')
        const end = new Date('2026-03-02')
        await tx.chunk.create({data: {
          sourceId: declaration.source.id, usageId: usage.id, pointPrelevementId: point.id,
          instructionStatus: 'VALIDATED', minDate: start, maxDate: end, flowType: 'PRELEVEMENT',
          chunkValues: {create: {metricTypeCode: 'volume', unit: 'm³', frequency: '1 day', periodStart: start, periodEnd: end, value: 15}}
        }})
        return point.id
      }
      await operation({tx, create, user, owner, addPoint, grantWrite, zoneId, usage})
      throw end
    }, {timeout: 30_000})
  } catch (error) {
    if (error !== end) throw error
  }
}

integration('vérification complète, trace privée, annulation et périmètre de tous les points', async t => {
  await fixture(async ({tx, create, user, owner, addPoint, grantWrite}) => {
    const declaration = await create()
    const {id: declarationId} = declaration
    t.is(declaration.verificationStatus, 'NON_VERIFIE')
    const pointId = await addPoint(declaration, true)
    const change = (action, revision, note) => changeVerification(tx, {declarationId, user, action, revision, note})
    const aggregate = () => getAuthorizedCumulativeAggregation({client: tx, pointIds: [pointId], user, sourceId: declaration.source.id,
      metricTypeCode: 'volume', aggregationFrequency: '1 day'})
    t.deepEqual(await verificationAccess(tx, user, declarationId), {canRead: true, canVerify: false})
    t.is((await t.throwsAsync(change('VERIFY', 0))).status, 403)
    await grantWrite()
    const first = await change('CLARIFY', 0, 'À revoir')
    t.is(first.verificationStatus, 'A_CLARIFIER')
    t.true((await aggregate()).hasUnverifiedDeclarations)
    t.is((await t.throwsAsync(change('VERIFY', 0))).status, 409)
    const second = await change('VERIFY', 1)
    t.is(second.verificationStatus, 'VERIFIE')
    t.false((await aggregate()).hasUnverifiedDeclarations)
    t.deepEqual((await aggregate()).values, [{date: '2026-03-01', value: 15}])
    const filtered = await listSourcesForAdmin({dossierNumber: declaration.code, verificationStatuses: ['VERIFIE'], view: 'summary'}, {client: tx})
    t.is(filtered.items[0].declaration.verificationStatus, 'VERIFIE')
    t.false('verificationEvents' in filtered.items[0].declaration)
    t.is((await listSourcesForAdmin({dossierNumber: declaration.code, verificationStatuses: ['NON_VERIFIE']}, {client: tx})).pagination.total, 0)
    await change('NOTE', 2, 'Contrôle interne')
    const result = await change('UNDO', 3)
    t.is(result.verificationStatus, 'A_CLARIFIER')
    t.is(result.verificationRevision, 4)
    t.deepEqual(result.verificationEvents.map(event => event.action), ['UNDO', 'NOTE', 'VERIFY', 'CLARIFY'])
    t.like(result.verificationEvents[1], {author: 'Agent Synthétique', note: 'Contrôle interne', origin: 'PE'})
    t.deepEqual(await loadVerificationDetail(tx, owner, declarationId), {canVerify: false})
    t.is(rowToExportObject(result).statutVerification, 'À clarifier')
    t.false('verificationEvents' in rowToExportObject(result))
    await addPoint(declaration, false)
    t.deepEqual(await loadVerificationDetail(tx, user, declarationId), {canVerify: false})
    t.is((await t.throwsAsync(change('VERIFY', 4))).status, 403)
    t.deepEqual(await verificationAccess(tx, {role: 'ADMIN'}, declarationId), {canRead: true, canVerify: true})
  })
})

integration('une décision DN conserve son auteur et sa date sans dupliquer l’historique', async t => {
  await fixture(async ({tx, create, user, addPoint, grantWrite}) => {
    const externalId = '80149:' + randomUUID()
    const declaration = await create(`reunion:DN:${externalId}`)
    const declarationId = declaration.id
    const input = {declarationId, status: 'VERIFIE', author: 'Test DN', externalId, sourceHash: 'abc', occurredAt: '2022-10-03T15:40:00Z'}
    t.true(await importDeclarationVerification(tx, input))
    t.false(await importDeclarationVerification(tx, {...input, batchId: 'new-run'}))
    await addPoint(declaration, true)
    await grantWrite()
    const history = await loadVerificationDetail(tx, user, declarationId)
    t.is(history.verificationEvents.length, 1)
    t.like(history.verificationEvents[0], {action: 'IMPORT', origin: 'DN', author: 'Test DN', occurredAt: new Date(input.occurredAt)})
    t.true(history.verificationEvents[0].createdAt > new Date(input.occurredAt))
    await t.throwsAsync(importDeclarationVerification(tx, {...input, externalId: 'autre'}))
    const result = await changeVerification(tx, {declarationId, user, action: 'UNDO', revision: 1})
    t.is(result.verificationStatus, 'NON_VERIFIE')
    t.false(await importDeclarationVerification(tx, input))
  })
})

integration('deux dossiers DN partiellement concurrents basculent sans doublon à la vérification et à son annulation', async t => {
  await fixture(async ({tx, owner, user, create, grantWrite, zoneId, usage}) => {
    await grantWrite()
    const point = await tx.pointPrelevement.create({data: {name: randomUUID(), sourceId: 'reunion:fixture:' + randomUUID(),
      waterBodyType: 'SOUTERRAIN', flowType: 'PRELEVEMENT', zones: {create: {zoneId}}}})
    await tx.declarantPointPrelevement.create({data: {declarantUserId: owner.id, pointPrelevementId: point.id, usageId: usage.id}})
    const deposit = async (date, status, rows) => {
      const externalId = '80149:' + randomUUID()
      const declaration = await create(`reunion:DN:${externalId}`)
      const declarationId = declaration.id
      await tx.declaration.update({where: {id: declarationId}, data: {createdAt: new Date(date)}})
      await importDeclarationVerification(tx, {declarationId, status, author: 'Agent DN de test', externalId, occurredAt: date})
      const start = day => new Date(Date.UTC(2026, 0, day, -4)).toISOString()
      const series = {nativeTemporal: true, seriesKey: externalId, pointPrelevement: point.sourceId, parameter: 'volume',
        unit: 'm³', frequency: '1 day', valueType: 'cumulative', metadata: {timezone: 'Indian/Reunion'},
        data: rows.map(([day, value]) => ({date: start(day), periodStart: start(day), periodEnd: start(day + 1), value, metadata: {row: day + 12}}))}
      await ingestDeclarationSeries({declarationId, client: tx, data: {nativeTemporal: true, series: [series]},
        processingMetadata: {provenance: 'DN', historicalAccepted: status === 'VERIFIE'}, logger: {log() {}, warn() {}, error() {}}})
      await reconcileDeclarationConflicts(tx, declarationId)
      return declaration
    }
    const earlier = await deposit('2026-02-01', 'VERIFIE', [[1, '11'], [2, '22']])
    const later = await deposit('2026-03-01', 'A_CLARIFIER', [[2, '32'], [3, '33']])
    const declarationId = later.id
    const scope = {startDate: '2026-01-01', endDate: '2026-01-03'}
    const exported = async () => {
      const rows = await queryExportRows({client: tx, user, filters: normalizeExportFilters({...scope, zoneIds: [zoneId]}), allowedZoneIds: [zoneId]})
      return rows.map(rowToExportObject).map(row => [row.valeur, row.statutVerification])
    }
    const aggregate = () => getAuthorizedCumulativeAggregation({client: tx, pointIds: [point.id], user, ...scope,
      metricTypeCode: 'volume', aggregationFrequency: '1 day'})
    const initial = [['11', 'Vérifié'], ['22', 'Vérifié'], ['33', 'À clarifier']]
    t.deepEqual(await exported(), initial)
    t.deepEqual((await aggregate()).values.map(row => row.value), [11, 22, 33])
    t.true((await aggregate()).hasUnverifiedDeclarations)
    const verify = () => changeVerification(tx, {declarationId, user, action: 'VERIFY', revision: 1, note: 'Observations internes'})
    await verify()
    t.deepEqual(await exported(), [['11', 'Vérifié'], ['32', 'Vérifié'], ['33', 'Vérifié']])
    t.deepEqual((await aggregate()).values.map(row => row.value), [11, 32, 33])
    t.false((await aggregate()).hasUnverifiedDeclarations)
    t.is((await t.throwsAsync(verify())).status, 409)
    const result = await changeVerification(tx, {declarationId, user, action: 'UNDO', revision: 2})
    t.is(result.verificationStatus, 'A_CLARIFIER')
    t.deepEqual(await exported(), initial)
    t.deepEqual((await aggregate()).values.map(row => row.value), [11, 22, 33])
    t.is(await reconcileDeclarationConflicts(tx, declarationId), 0)
    t.deepEqual(await exported(), initial)
    const originals = await tx.chunkValue.count({where: {chunk: {sourceId: {in: [earlier.source.id, later.source.id]},
      seriesKey: {not: {endsWith: ':dn-selection'}}}}})
    t.is(originals, 4)
    const feed = await buildDeclarantDeclarationFeed({user: owner, includeMeta: false, limit: 2, client: tx,
      findReadableDeclarantUserIds: async () => [owner.id], decorateDeclarationTypes: async rows => rows})
    t.deepEqual(feed.data.map(row => row.declaration.verificationStatus), ['A_CLARIFIER', 'VERIFIE'])
    t.notRegex(JSON.stringify(feed), /Observations internes|Agent DN de test|verificationEvents/)

    // A prior manual decision is stored on the derived publication.
    const child = await tx.chunk.findFirstOrThrow({where: {sourceId: later.source.id, seriesKey: {endsWith: ':dn-selection'}}})
    await tx.chunk.update({where: {id: child.id}, data: {metadata: {...child.metadata, nativeLatestDepositResolution: {version: 1}}}})
    await changeVerification(tx, {declarationId, user, action: 'VERIFY', revision: 3})
    t.is(await reconcileDeclarationConflicts(tx, declarationId), 0)
    t.deepEqual(await exported(), [['11', 'Vérifié'], ['22', 'Vérifié'], ['33', 'Vérifié']])
    const publication = await tx.chunk.findUniqueOrThrow({where: {id: child.id}})
    t.is(publication.instructionStatus, child.instructionStatus)
    t.deepEqual(publication.metadata.nativeLatestDepositResolution, {version: 1})
  })
})

integration('la reprise de grandes séries conserve les identifiants des mesures non modifiées', async t => {
  await fixture(async ({tx, create, addPoint}) => {
    const declaration = await create('reunion:DN:80149:' + randomUUID())
    await addPoint(declaration, true)
    const chunk = await tx.chunk.findFirstOrThrow({where: {sourceId: declaration.source.id}})
    const {syncDnReadings} = await import('../../declaration-importer/dn-values.js')
    const values = Array.from({length: 1001}, (_, i) => ({
      periodStart: new Date(i * 60000), periodEnd: new Date((i + 1) * 60000),
      metricTypeCode: 'volume', frequency: '1 minute', unit: 'm³', value: '12.3', metadata: {nativeTemporal: true, row: i}
    }))
    await syncDnReadings(tx, {old: chunk, chunk, values})
    const first = await tx.chunkValue.findFirstOrThrow({where: {chunkId: chunk.id, periodStart: values[0].periodStart}})
    values[1].value = '0.0021'
    await syncDnReadings(tx, {old: chunk, chunk, values})
    t.is(await tx.chunkValue.count({where: {chunkId: chunk.id}}), 1001)
    t.truthy(await tx.chunkValue.findUnique({where: {id: first.id}}))
    t.is(await tx.chunkValueReplacement.count({where: {replacedChunkId: chunk.id}}), 2)
  })
})
