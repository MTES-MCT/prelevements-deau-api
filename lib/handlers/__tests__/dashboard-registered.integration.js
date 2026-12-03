/* eslint-disable no-await-in-loop -- Guarded fixtures and cold/hot comparisons run sequentially in one rollback-only transaction. */
import process from 'node:process'
import {randomUUID} from 'node:crypto'
import test from 'ava'
import {prisma} from '../../../db/prisma.js'
import {requireDisposableDatabase} from '../../util/test-helpers/disposable-database.js'
import {refreshDeclarantsLastDeclarationAt} from '../../models/declarant.js'
import {getSourceForAdmin, getSourceForInstructor, listSourcesForAdmin} from '../../services/instructor-sources.js'
import {refreshChunkValueSummaries} from '../../services/chunk-value-summaries.js'
import {buildDashboardMissingPoints, getDeclarationPeriodOptions, getRegisteredPoints, getRegisteredPrelevementsByUsage} from '../dashboard.js'

const integration = process.env.METER_INTEGRATION_TESTS === '1' ? test.serial : test.skip
test.before(() => { if (process.env.METER_INTEGRATION_TESTS === '1') requireDisposableDatabase() })
test.after.always(async () => { await prisma.$disconnect(); await globalThis.pgPool?.end() })

const value = (start, end = start, changes = {}) => ({metricTypeCode: 'volume', unit: 'm³', frequency: 'irregular', value: 0,
  periodStart: new Date(start), periodEnd: new Date(end), metadata: {nativeTemporal: true}, ...changes})

async function withFixture(run) {
  const rollback = new Error('ROLLBACK_REGISTERED_DASHBOARD')
  try {
    await prisma.$transaction(async client => {
      const zoneIds = [randomUUID(), randomUUID()]
      for (const id of zoneIds) await client.$executeRaw`INSERT INTO "Zone" (id,code,type,name,coordinates,"createdAt","updatedAt")
        VALUES (${id}::uuid,${id},'SAGE','Territoire synthétique enregistré',
        ST_Multi(ST_GeomFromText('POLYGON((0 0,0 1,1 1,1 0,0 0))',4326)),CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`
      const actors = []
      for (let i = 0; i < 2; i++) actors.push(await client.user.create({data: {role: 'DECLARANT',
        declarant: {create: {declarantRole: 'PRELEVEUR', preleveurType: 'IRRIGANT'}}}}))
      const cases = []
      const createUsage = data => client.sandreWaterUse.create({data: {code: `r${randomUUID().slice(0, 12)}`,
        kind: 'USAGE', label: 'Usage enregistré synthétique', ...data}})
      const defaults = {kind: 'native', values: [], expected: true, zoneId: zoneIds[0], deleted: false,
        status: 'VALIDATED', sourceType: 'API', sourceStatus: 'COMPLETED', actorField: 'preleveurUserId',
        chunkActorId: actors[0].id, declarationOwnerId: actors[0].id, declarationCreatorId: null,
        minDate: '2026-02-01', maxDate: '2026-02-28'}
      const add = async (options = {}) => {
        const {label, kind, values, expected, zoneId, deleted, status, sourceType, sourceStatus, actorField,
          chunkActorId, declarationOwnerId, declarationCreatorId, minDate, maxDate, metadata} = {...defaults, ...options}
        let {usage} = options
        usage ??= await createUsage({label})
        const point = await client.pointPrelevement.create({data: {name: label, waterBodyType: 'SUPERFICIELLE',
          flowType: options.pointFlowType ?? 'PRELEVEMENT', deletedAt: deleted ? new Date() : null, zones: {create: {zoneId}}}})
        await client.declarantPointPrelevement.create({data: {pointPrelevementId: point.id, declarantUserId: actors[0].id, usageId: usage.id}})
        const declaration = sourceType === 'DECLARATION' ? await client.declaration.create({data: {
          code: randomUUID().slice(0, 6), type: 'ANNUAL', waterWithdrawalType: 'volume',
          declarantUserId: declarationOwnerId, createdByDeclarantUserId: declarationCreatorId
        }}) : null
        const source = await client.source.create({data: {type: sourceType, status: sourceStatus, declarationId: declaration?.id}})
        const chunk = await client.chunk.create({data: {sourceId: source.id, usageId: usage.id, pointPrelevementId: point.id,
          [actorField]: chunkActorId, minDate: new Date(minDate), maxDate: new Date(maxDate), instructionStatus: status, flowType: options.chunkFlowType,
          calculationStrategy: kind === 'meter' ? 'METER' : 'GENERIC',
          metadata: metadata ?? (kind === 'native' ? {nativeTemporal: true, timezone: 'Indian/Reunion'} : {}),
          chunkValues: {create: values}}})
        const scenario = {label, point, usage, source, chunk, expected}
        cases.push(scenario)
        return scenario
      }
      await run({client, zoneIds, actors, cases, add, createUsage})
      throw rollback
    }, {timeout: 60000})
  } catch (error) { if (error !== rollback) throw error }
}

async function compareColdAndWarm(t, f, periodType = 'month', periodKey = '2026-02', options = {}) {
  const {client, cases, zoneIds} = f
  const args = [zoneIds.slice(0, 1), periodType, periodKey, {client, ...options}]
  const cold = await getRegisteredPrelevementsByUsage(...args)
  const byUsage = new Map(cold.map(row => [row.usage.id, row]))
  for (const scenario of cases) {
    const rootId = scenario.usage.parentId ?? scenario.usage.id
    if (scenario.expected === null) t.false(byUsage.has(rootId), scenario.label)
    else t.like(byUsage.get(rootId), {declaredPointsCount: Number(scenario.expected),
      missingPointsCount: Number(!scenario.expected), totalPointsCount: 1}, scenario.label)
  }
  await refreshChunkValueSummaries(cases.map(item => item.chunk.id), {client})
  const hot = await getRegisteredPrelevementsByUsage(...args)
  t.deepEqual(hot, cold)
  return hot
}

integration('déclarations enregistrées : trous natifs, périodes longues, instants Réunion et métadonnées legacy restent distincts', async t => {
  await withFixture(async f => {
    const {add} = f
    await add({label: 'Trou natif février', expected: false,
      values: [value('2026-01-01T20:00:00Z', '2026-01-02T20:00:00Z'), value('2026-03-01T20:00:00Z', '2026-03-02T20:00:00Z')]})
    await add({label: 'Longue période native', values: [value('2025-10-31T20:00:00Z', '2026-05-31T20:00:00Z')]})
    await add({label: 'Instant début février Réunion', values: [value('2026-01-31T20:00:00Z')]})
    await add({label: 'Instant fin février Réunion', expected: false, values: [value('2026-02-28T20:00:00Z')]})
    await add({label: 'Intervalle finit au début', expected: false, values: [value('2026-01-01T20:00:00Z', '2026-01-31T20:00:00Z')]})
    await add({label: 'Intervalle commence à la fin', expected: false, values: [value('2026-02-28T20:00:00Z', '2026-03-01T20:00:00Z')]})
    await add({label: 'Valeur zéro reste déclarée', values: [value('2026-02-10T20:00:00Z', '2026-02-11T20:00:00Z')]})
    await add({label: 'Métrique native sans volume', values: [value('2026-02-10T20:00:00Z', undefined, {metricTypeCode: 'pH', unit: 'autre', frequency: 'instant'})]})
    await add({label: 'Chunk natif vide', expected: false})
    await add({label: 'Legacy sans valeurs', kind: 'legacy'})
    await add({label: 'Legacy sans clé native', kind: 'legacy', metadata: {other: true}})
    await add({label: 'Marqueur native faux', kind: 'legacy', metadata: {nativeTemporal: false}})
    await add({label: 'Marqueur native chaîne texte', kind: 'legacy', metadata: {nativeTemporal: 'true'}})
    await add({label: 'Legacy hors période', kind: 'legacy', expected: false, minDate: '2026-01-01', maxDate: '2026-01-31'})
    await compareColdAndWarm(t, f)
  })
})

integration('déclarations enregistrées METER : présence exacte, trous, alias et frontières du mois Paris', async t => {
  await withFixture(async f => {
    const meter = options => f.add({kind: 'meter', ...options})
    await meter({label: 'Trou METER février', expected: false,
      values: [value('2026-01-01T23:00:00Z', '2026-01-02T23:00:00Z'), value('2026-03-01T23:00:00Z', '2026-03-02T23:00:00Z')]})
    await meter({label: 'Long intervalle METER', values: [value('2025-11-30T23:00:00Z', '2026-05-31T22:00:00Z')]})
    await meter({label: 'METER début exact', values: [value('2026-01-31T23:00:00Z', '2026-02-01T23:00:00Z')]})
    await meter({label: 'METER fin exclusive', expected: false, values: [value('2026-01-01T23:00:00Z', '2026-01-31T23:00:00Z')]})
    await meter({label: 'METER début mois suivant', expected: false, values: [value('2026-02-28T23:00:00Z', '2026-03-01T23:00:00Z')]})
    await meter({label: 'METER alias historique', values: [value('2026-02-10T23:00:00Z', '2026-02-11T23:00:00Z', {metricTypeCode: 'volume prélevé'})]})
    await meter({label: 'METER index seul', expected: false, values: [value('2026-02-10T23:00:00Z', '2026-02-11T23:00:00Z', {metricTypeCode: 'index'})]})
    await meter({label: 'METER fréquence régulière', expected: false, values: [value('2026-02-10T23:00:00Z', '2026-02-11T23:00:00Z', {frequency: '1 day'})]})
    await meter({label: 'METER vide', expected: false})
    await meter({label: 'METER et natif combinés gardent la branche native', metadata: {nativeTemporal: true},
      values: [value('2026-02-10T20:00:00Z', undefined, {metricTypeCode: 'pH', frequency: 'instant', unit: 'autre'})]})
    await compareColdAndWarm(t, f)
  })
})

for (const [periodKey, start, end] of [
  ['2026-W13', '2026-03-22T23:00:00.000Z', '2026-03-29T22:00:00.000Z'],
  ['2026-W43', '2026-10-18T22:00:00.000Z', '2026-10-25T23:00:00.000Z']
]) {
  integration(`déclarations enregistrées METER : semaine Paris ${periodKey} garde sa durée DST exacte`, async t => {
    await withFixture(async f => {
      const meter = options => f.add({kind: 'meter', ...options})
      await meter({label: 'Intervalle traverse toute la semaine', values: [value(start, end)]})
      await meter({label: 'Dernière milliseconde incluse', values: [value(new Date(+new Date(end) - 1).toISOString(), end)]})
      await meter({label: 'Fin au début exclue', expected: false, values: [value(new Date(+new Date(start) - 1).toISOString(), start)]})
      await meter({label: 'Début à la fin exclu', expected: false, values: [value(end, new Date(+new Date(end) + 1).toISOString())]})
      await compareColdAndWarm(t, f, 'week', periodKey)
    })
  })
}

integration('déclarations enregistrées : caches chauds respectent acteurs, source, instruction, usages et territoire', async t => {
  await withFixture(async f => {
    const {client, add, actors, zoneIds, createUsage} = f
    const values = [value('2026-02-10T20:00:00Z', '2026-02-11T20:00:00Z')]
    await add({label: 'Acteur préleveur API', values})
    await add({label: 'Acteur déposant API', values, actorField: 'submittedByDeclarantUserId'})
    await add({label: 'Acteur collecteur API', values, actorField: 'collecteurUserId'})
    await add({label: 'Acteur étranger API', values, chunkActorId: actors[1].id, expected: false})
    await add({label: 'Propriétaire déclaration', values, sourceType: 'DECLARATION', chunkActorId: actors[1].id})
    await add({label: 'Créateur déclaration', values, sourceType: 'DECLARATION', declarationOwnerId: actors[1].id,
      declarationCreatorId: actors[0].id, chunkActorId: actors[1].id})
    await add({label: 'Déclaration étrangère malgré acteur chunk', values, sourceType: 'DECLARATION', declarationOwnerId: actors[1].id, expected: false})
    await add({label: 'PENDING reste déclaré', values, status: 'PENDING'})
    await add({label: 'Source en traitement', values, sourceStatus: 'PROCESSING', expected: false})
    await add({label: 'Source en erreur', values, sourceStatus: 'FAILED', expected: false})
    await add({label: 'Ancienne série rejetée', values, status: 'REJECTED', expected: false})
    await add({label: 'Source batch exclue', values, sourceType: 'BATCH', expected: false})
    await add({label: 'PP supprimé exclu', values, deleted: true, expected: null})
    await add({label: 'PP autre territoire exclu', values, zoneId: zoneIds[1], expected: null})
    const visible = await createUsage({dashboardVisible: true})
    const visibleChild = await createUsage({kind: 'SUB_USAGE', parentId: visible.id})
    await add({label: 'Sous-usage rattaché au parent visible', values, usage: visibleChild})
    const hidden = await createUsage({dashboardVisible: false})
    const child = await createUsage({kind: 'SUB_USAGE', parentId: hidden.id})
    await add({label: 'Usage invisible', values, usage: hidden, expected: null})
    await add({label: 'Sous-usage parent invisible', values, usage: child, expected: null})
    await compareColdAndWarm(t, f, 'month', '2026-02', {declarantUserIds: [actors[0].id]})
    t.deepEqual(await getRegisteredPrelevementsByUsage([zoneIds[0]], 'month', '2026-02', {client, declarantUserIds: []}), [])
    t.deepEqual(await getRegisteredPrelevementsByUsage([], 'month', '2026-02', {client}), [])
    await client.source.updateMany({where: {id: {in: f.cases.map(item => item.source.id)}}, data: {status: 'PROCESSING'}})
    const after = await getRegisteredPrelevementsByUsage([zoneIds[0]], 'month', '2026-02', {client, declarantUserIds: [actors[0].id]})
    t.true(after.every(row => row.declaredPointsCount === 0))
    t.true((await client.chunkValueSummary.findMany({where: {chunkId: {in: f.cases.map(item => item.chunk.id)}}})).every(row => row.valid))
  })
})

integration('un recalcul compteur actualise ses mois et sa présence, même après construction du résumé', async t => {
  await withFixture(async ({add, client, zoneIds}) => {
    const {chunk} = await add({kind: 'meter', label: 'Compteur recalculé', values: [
      value('2024-11-08', '2024-11-10', {metricTypeCode: 'index'})
    ]})
    const selectedZone = zoneIds.slice(0, 1)
    const months = async () => (await getDeclarationPeriodOptions(selectedZone, 'month', {
      client, now: new Date('2026-02-10')
    })).map(option => option.value)
    const declared = async month => (await getRegisteredPrelevementsByUsage(selectedZone, 'month', month, {client}))[0].declaredPointsCount
    await refreshChunkValueSummaries([chunk.id], {client})
    t.deepEqual(await months(), ['2026-02', '2024-11'])
    t.is(await declared('2024-11'), 0)
    await client.chunkValue.updateMany({where: {chunkId: chunk.id}, data: {
      metricTypeCode: 'volume prélevé', periodStart: new Date('2025-06-04'), periodEnd: new Date('2025-06-05')
    }})
    t.deepEqual(await months(), ['2026-02', '2025-06'])
    t.is(await declared('2024-11'), 0)
    t.is(await declared('2025-06'), 1)
    await client.chunkValue.deleteMany({where: {chunkId: chunk.id}})
    t.deepEqual(await months(), ['2026-02'])
    t.is(await declared('2025-06'), 0)
  })
})

integration('seuls les prélèvements alimentent les comptes, les périodes et la liste des points manquants', async t => {
  await withFixture(async ({client, zoneIds, add}) => {
    const values = [value('2026-02-05', '2026-02-06')]
    const registered = await add({label: 'Prélèvement déclaré sans type de série historique', values})
    const missing = await add({label: 'Prélèvement sans déclaration', usage: registered.usage})
    const dischargeSeries = await add({label: 'Prélèvement avec une série de rejet', usage: registered.usage, chunkFlowType: 'REJET', values})
    const dischargePoint = await add({label: 'Rejet déclaré', pointFlowType: 'REJET', values: [...values, value('2024-07-12')]})
    await add({label: 'Rejet sans déclaration', pointFlowType: 'REJET', usage: dischargePoint.usage})

    const scope = [zoneIds[0]]
    const counts = await getRegisteredPoints(scope, 'month', '2026-02', {client})
    t.deepEqual(new Set(counts.pointIds), new Set([registered.point.id, missing.point.id, dischargeSeries.point.id]))
    t.deepEqual(new Set(counts.missingPointIds), new Set([missing.point.id, dischargeSeries.point.id]))
    t.is(counts.byUsage.length, 1)
    t.like(counts.byUsage[0], {usage: {id: registered.usage.id}, totalPointsCount: 3, declaredPointsCount: 1, missingPointsCount: 2})

    const periods = await getDeclarationPeriodOptions(scope, 'month', {client, now: new Date('2026-03-01')})
    t.deepEqual(periods.map(p => p.value), ['2026-03', '2026-02'])
    const page = await buildDashboardMissingPoints({role: 'ADMIN'}, {zoneId: zoneIds[0], periodType: 'month', period: '2026-02'}, client)
    t.like(page, {total: 2, unfilteredTotal: 2})
    t.deepEqual(new Set(page.points.map(p => p.id)), new Set(counts.missingPointIds))
    t.deepEqual(page.usageOptions.map(u => u.id), [registered.usage.id])
  })
})

integration('la liste des points sans déclaration réutilise le total distinct et exige des droits sur chaque point compté', async t => {
  await withFixture(async ({client, zoneIds, actors, add, createUsage}) => {
    const {point} = await add({label: 'Point déclaré multi-usages', values: [value('2026-02-05', '2026-02-06')]})
    const extraUsage = await createUsage({label: 'Autre usage du point'})
    const exploitation = await client.declarantPointPrelevement.findFirstOrThrow({where: {pointPrelevementId: point.id}})
    await client.declarantPointPrelevementSecondaryUsage.create({data: {exploitationId: exploitation.id, usageId: extraUsage.id}})
    const missing = await add({label: 'Point de rejet sans déclaration'})
    await client.pointPrelevement.update({where: {id: missing.point.id}, data: {flowType: 'REJET'}})
    const result = await getRegisteredPoints([zoneIds[0]], 'month', '2026-02', {client})
    t.is(result.pointIds.length, 2)
    t.is(result.byUsage.length, 3)
    t.deepEqual(result.missingPointIds, [missing.point.id])
    const filters = {zoneId: zoneIds[0], periodType: 'month', period: '2026-02'}
    const owner = {id: actors[0].id, role: 'DECLARANT'}
    const response = await buildDashboardMissingPoints(owner, filters, client)
    t.deepEqual(response.points, [{id: missing.point.id, name: missing.point.name, flowType: 'REJET', communeName: null,
      canReadDetail: true, establishments: [], usages: [{id: missing.usage.id, code: missing.usage.code, label: missing.usage.label, color: missing.usage.color}]}])
    await client.declarantPointPrelevement.update({where: {id: exploitation.id}, data: {declarantUserId: actors[1].id}})
    // Even when the requested missing point itself belongs to the viewer, one
    // inaccessible counted point prevents opening the collective list.
    t.is((await t.throwsAsync(buildDashboardMissingPoints(owner, filters, client))).statusCode, 403)
    t.is((await t.throwsAsync(buildDashboardMissingPoints(owner, {...filters, zoneId: zoneIds[1]}, client))).statusCode, 403)
    const page = await buildDashboardMissingPoints({role: 'ADMIN'}, {...filters, page: '2'}, client)
    t.is(page.page, 1)
    t.is(page.total, 1)
    t.is(page.periodLabel, 'Février 2026')
  })
})

integration('les points manquants restent distincts et les noms et codes recherchables suivent les droits de chaque rôle', async t => {
  await withFixture(async ({client, zoneIds, actors, add, createUsage}) => {
    const {point, usage, chunk} = await add({label: 'Prise du Frêne'})
    await client.pointPrelevement.update({where: {id: point.id}, data: {communeName: 'Saint-André', zones: {create: {zoneId: zoneIds[1]}}}})
    const [owner, other] = actors
    await client.user.update({where: {id: owner.id}, data: {firstName: 'Élodie', lastName: 'Noël'}})
    await client.declarant.update({where: {userId: other.id}, data: {socialReason: 'Société des Près'}})
    const original = await client.declarantPointPrelevement.findFirstOrThrow({where: {pointPrelevementId: point.id}})
    await client.chunk.update({where: {id: chunk.id}, data: {exploitationId: original.id}})
    await client.declarantPointPrelevement.update({where: {id: original.id}, data: {countingCode: 'PUBLIC-É10'}})
    await client.declarantPointPrelevement.create({data: {pointPrelevementId: point.id, declarantUserId: owner.id,
      countingCode: 'PUBLIC-É20', usageId: usage.id}})
    const otherUsage = await createUsage({label: 'Grand usage B', color: '#A45106'})
    const sub = await createUsage({kind: 'SUB_USAGE', parentId: otherUsage.id, label: 'Sous-usage confidentiel'})
    const shared = await client.declarantPointPrelevement.create({data: {pointPrelevementId: point.id, declarantUserId: other.id,
      countingCode: 'AUTRE-É2', usageId: sub.id}})
    await client.declarantPointPrelevementSecondaryUsage.create({data: {exploitationId: shared.id, usageId: usage.id}})
    const role = {role: 'ADMIN'}
    const params = {zoneId: zoneIds[0], periodType: 'month', period: '2026-02'}
    const find = (user, fields = {}) => buildDashboardMissingPoints(user, {...params, ...fields}, client)
    const global = await find(role, {q: 'frene', usageId: otherUsage.id})
    t.is(global.total, 1)
    t.is(global.unfilteredTotal, 1)
    t.deepEqual(global.zones, [{id: zoneIds[0], type: 'SAGE', name: 'Territoire synthétique enregistré'}])
    t.is(global.points[0].communeName, 'Saint-André')
    t.is(global.points[0].usages.find(item => item.id === otherUsage.id)?.color, '#A45106')
    t.is(global.usageOptions.find(item => item.id === otherUsage.id)?.color, '#A45106')
    t.deepEqual(global.usageOptions.map(u => u.id).sort(), [otherUsage.id, usage.id].sort())
    t.deepEqual(global.points[0].establishments.flatMap(e => e.countingCodes).sort(), ['AUTRE-É2', 'PUBLIC-É10', 'PUBLIC-É20'])
    for (const q of ['ANDRE', 'societe DES pres', 'AUTRE-E2', 'elodie']) t.is((await find(role, {q})).total, 1)
    t.is((await find(role, {q: '%'})).total, 0)
    t.is((await find(owner, {q: 'AUTRE-E2'})).total, 0)
    t.is((await find(owner, {q: 'societe'})).total, 0)
    t.deepEqual((await find(owner)).points[0].establishments, [{name: 'Élodie Noël', countingCodes: ['PUBLIC-É10', 'PUBLIC-É20']}])
    t.deepEqual((await find(owner)).usageOptions.map(u => u.id), [usage.id])
    const collector = await client.user.create({data: {role: 'DECLARANT', declarant: {create: {declarantRole: 'COLLECTEUR'}}}, include: {declarant: true}})
    await client.declarantCollecteurExploitation.create({data: {collecteurUserId: collector.id, exploitationId: shared.id}})
    const delegated = await find(collector)
    t.deepEqual(delegated.points[0].establishments, [{name: 'Société des Près', countingCodes: ['AUTRE-É2']}])
    t.is((await find(collector, {q: 'Noel'})).total, 0)

    const instructor = await client.user.create({data: {role: 'INSTRUCTOR', instructor: {create: {}}}})
    const grant = (zoneId, permissions) => client.instructorZone.create({data: {zoneId, instructorUserId: instructor.id,
      startDate: new Date('2000-01-01'), permissions: {create: permissions.map(permission => ({permission}))}}})
    const first = await grant(zoneIds[0], ['zone.dashboard.read', 'pp.list'])
    await grant(zoneIds[1], ['declarant.list'])
    t.deepEqual((await find(instructor)).points[0].establishments, [])
    t.false((await find(instructor)).points[0].canReadDetail)
    await client.instructorZonePermission.createMany({data: ['pp.detail.read', 'exploitation.list'].map(permission => ({permission, instructorZoneId: first.id}))})
    const codesOnly = await find(instructor, {q: 'autre-e2'})
    t.true(codesOnly.points[0].canReadDetail)
    t.deepEqual(codesOnly.points[0].establishments, [{name: null, countingCodes: ['AUTRE-É2', 'PUBLIC-É10', 'PUBLIC-É20']}])
    t.is((await find(instructor, {q: 'societe'})).total, 0)
    await client.instructorZonePermission.create({data: {permission: 'declarant.list', instructorZoneId: first.id}})
    t.is((await find(instructor, {q: 'societe'})).total, 1)
  })
})

integration('la pagination borne les résultats et les filtres gardent les grands usages de tout le périmètre', async t => {
  await withFixture(async ({client, zoneIds, actors, createUsage}) => {
    const usages = await Promise.all(['Grand usage A', 'Grand usage B'].map(label => createUsage({label})))
    const points = Array.from({length: 55}, (_, i) => ({id: randomUUID(), name: 'Point '+String(i).padStart(3, '0'),
      waterBodyType: 'SOUTERRAIN', flowType: 'PRELEVEMENT'}))
    await client.pointPrelevement.createMany({data: points})
    await client.pointPrelevementZone.createMany({data: points.map(p => ({pointPrelevementId: p.id, zoneId: zoneIds[0]}))})
    await client.declarantPointPrelevement.createMany({data: points.map((p, i) => ({pointPrelevementId: p.id, declarantUserId: actors[0].id, usageId: usages[Number(i > 49)].id}))})
    const params = {zoneId: zoneIds[0], periodType: 'week', period: '2026-W06'}
    const find = query => buildDashboardMissingPoints({role: 'ADMIN'}, {...params, ...query}, client)
    const page = await find({pageSize: 50, page: 2})
    t.is(page.pageSize, 50)
    t.is(page.total, 55)
    t.deepEqual(page.points.map(p => p.name), points.slice(50).map(p => p.name))
    const none = await find({q: 'inconnu', page: 99})
    t.like(none, {page: 1, total: 0, unfilteredTotal: 55, points: []})
    t.deepEqual(none.usageOptions.map(x => x.id), usages.map(x => x.id))
    const filtered = await find({usageId: usages[1].id, q: 'Point 05', page: 99})
    t.like(filtered, {page: 1, total: 5, unfilteredTotal: 55})
    t.deepEqual(filtered.usageOptions, none.usageOptions)
    t.is((await t.throwsAsync(find({usageId: 'invalide'}))).statusCode, 400)
    t.is((await t.throwsAsync(find({pageSize: 10000}))).statusCode, 400)
  })
})

integration('un retrait conserve le dossier historique et enlève son point du numérateur et de l’activité', async t => {
  await withFixture(async ({client, zoneIds, actors, add}) => {
    const {source, point} = await add({label: 'Dossier retiré', sourceType: 'DECLARATION', kind: 'generic',
      values: [value('2026-02-01', '2026-02-28')], declarationCreatorId: actors[1].id})
    const count = () => getRegisteredPoints([zoneIds[0]], 'month', '2026-02', {client})
    const actorIds = actors.map(actor => actor.id)
    const activity = async () => {
      await refreshDeclarantsLastDeclarationAt(actorIds, {client})
      return client.declarant.findMany({where: {userId: {in: actorIds}}, select: {lastDeclarationAt: true}})
    }
    t.is((await count()).byUsage[0].declaredPointsCount, 1)
    t.true((await activity()).every(actor => actor.lastDeclarationAt instanceof Date))

    const withdrawnAt = new Date()
    const {code} = await client.declaration.update({where: {id: source.declarationId},
      data: {withdrawnAt, processingStatus: 'WITHDRAWN', processingEvents: {create: {status: 'WITHDRAWN',
        metadata: {files: ['index.xlsx'], privateDetail: 'Ne doit pas être publié'}}}}})
    await client.chunk.deleteMany({where: {sourceId: source.id}})
    const result = await count()
    t.is(result.byUsage[0].declaredPointsCount, 0)
    t.deepEqual(result.pointIds, [point.id])
    t.deepEqual(result.missingPointIds, [point.id])
    t.true((await activity()).every(actor => actor.lastDeclarationAt === null))

    const history = await getSourceForAdmin(source.id, {client})
    t.is(history.declaration.processingStatus, 'WITHDRAWN')
    t.deepEqual(history.declaration.processingEvents[0].metadata, {files: ['index.xlsx']})
    t.deepEqual(history.chunks, [])
    t.deepEqual(history.declaration.files, [])
    const instructor = await getSourceForInstructor(source.id, {readZoneIds: [zoneIds[0]], canDownloadFiles: false}, {client})
    t.is(instructor.declaration.processingStatus, 'WITHDRAWN')
    t.deepEqual(instructor.declaration.processingEvents, [])
    t.is(await getSourceForInstructor(source.id, {readZoneIds: [zoneIds[1]]}, {client}), null)

    const list = statuses => listSourcesForAdmin({dossierNumber: code, statuses, view: 'summary'}, {client})
    t.is((await list(['VALIDATED', 'TO_INSTRUCT'])).pagination.total, 0)
    t.is((await list(['WITHDRAWN', 'VALIDATED'])).items[0].id, source.id)
    t.deepEqual((await list(['WITHDRAWN'])).items[0].declaration.withdrawnAt, withdrawnAt)
  })
})
