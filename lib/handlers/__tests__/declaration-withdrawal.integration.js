/* eslint-disable no-await-in-loop -- Requests exercise successive readings of the same meter. */
import {randomUUID} from 'node:crypto'
import process from 'node:process'
import {setTimeout as delay} from 'node:timers/promises'
import test from 'ava'
import express from 'express'
import request from 'supertest'
import {prisma} from '../../../db/prisma.js'
import {createRoutes} from '../../routes.js'
import {createSessionToken} from '../../models/session-token.js'
import {createServiceAccountImpersonationToken} from '../../models/service-account-token.js'
import {auditMiddleware} from '../../audit/middleware.js'
import {requestPerformanceMiddleware} from '../../util/request-performance.js'
import {purgeWithdrawnFiles} from '../../services/withdrawn-declaration-files.js'
import {requireDisposableDatabase} from '../../util/test-helpers/disposable-database.js'

const enabled = process.env.METER_INTEGRATION_TESTS === '1'
const integration = enabled ? test.serial : test.skip
test.before(() => { if (enabled) requireDisposableDatabase() })
test.after.always(async () => { await prisma.$disconnect(); await globalThis.pgPool?.end() })

// HTTP audit events are finalized after Express emits finish.
async function completedAuditEvent(targetId, actionType) {
  const where = {targetId, actionType, outcome: 'SUCCESS'}
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const event = await prisma.auditEvent.findFirst({where})
    if (event) return event
    await delay(25)
  }
  return prisma.auditEvent.findFirstOrThrow({where})
}

function api(user, impersonation = false) {
  const app = express()
  app.use(express.json(), (req, res, next) => {
    req.user = user
    req.userRole = user.role
    req.auth = {type: 'USER_SESSION', impersonation}
    next()
  }, createRoutes())
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({message: error.message}))
  return request(app)
}

async function adminSession(t) {
  const app = express()
  app.use(express.json(), requestPerformanceMiddleware, auditMiddleware, createRoutes())
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({message: error.message}))
  const withToken = token => request.agent(app).set('Authorization', 'Bearer ' + token)
  const admin = await prisma.user.create({data: {role: 'ADMIN'}})
  const {token} = await createSessionToken(admin.id, admin.role, 3600, {authVersion: admin.authVersion})
  const direct = withToken(token)
  const asUser = async user => {
    const started = await direct.post('/admin/impersonations').send({userId: user.id})
    t.is(started.status, 201, JSON.stringify(started.body.message))
    return withToken(started.body.token)
  }
  return {admin, direct, asUser, withToken}
}

const declarant = (role = 'PRELEVEUR') => prisma.user.create({data: {role: 'DECLARANT',
  declarant: {create: {declarantRole: role, preleveurType: role === 'PRELEVEUR' ? 'IRRIGANT' : null}}}})

async function fixture() {
  const [owner, collector, usage, point] = await Promise.all([
    declarant(), declarant('COLLECTEUR'), prisma.sandreWaterUse.findFirstOrThrow({where: {kind: 'USAGE'}}),
    prisma.pointPrelevement.create({data: {name: 'Retrait ' + randomUUID(), waterBodyType: 'SUPERFICIELLE', flowType: 'PRELEVEMENT'}})
  ])
  const exploitation = await prisma.declarantPointPrelevement.create({data: {declarantUserId: owner.id,
    pointPrelevementId: point.id, usageId: usage.id, collecteurs: {create: {collecteurUserId: collector.id}}}})
  return {owner, collector, entry: {exploitationId: exploitation.id, pointPrelevementId: point.id, usageId: usage.id}}
}

async function newReading(t, client, entry, day, value) {
  const body = {measurementType: 'INDEX', readingDate: '2026-01-' + day, entries: [{...entry, value}]}
  const preview = await client.post('/declarations/quick/preview').send(body)
  t.is(preview.status, 200, JSON.stringify(preview.body))
  const saved = await client.post('/declarations/quick').send({...body, previewToken: preview.body.data.previewToken})
  t.is(saved.status, 201, JSON.stringify(saved.body))
  return saved.body.data.id
}

const pathFor = id => '/declarations/' + id
const previewFor = (actor, id) => actor.post(pathFor(id) + '/withdrawal/preview').send({})

integration('le retrait d’un index intermédiaire réunit les périodes et garde un seul événement de suppression', async t => {
  const {owner, entry} = await fixture()
  const actor = api(owner)
  await newReading(t, actor, entry, '01', 1350)
  const id = await newReading(t, actor, entry, '10', 1500)
  const original = await previewFor(actor, id)
  t.is(original.status, 200, JSON.stringify(original.body))
  await newReading(t, actor, entry, '20', 1700)
  t.is((await actor.delete(pathFor(id)).send({previewToken: original.body.data.previewToken})).status, 409)
  const preview = await previewFor(actor, id)
  t.is(preview.status, 200, JSON.stringify(preview.body))
  t.true(preview.body.data.changes.some(change => change.before === null && change.after === 350))
  const read = () => prisma.declaration.findUniqueOrThrow({where: {id}, include: {receipts: true,
    processingEvents: {where: {status: 'WITHDRAWN'}}, source: {include: {chunks: true}}}})
  const before = await read()
  t.is(before.withdrawnAt, null)
  t.true(before.source.chunks.length > 0)
  const token = {previewToken: preview.body.data.previewToken}
  const confirmed = await actor.delete(pathFor(id)).send(token)
  t.is(confirmed.status, 200, JSON.stringify(confirmed.body))
  t.is((await actor.delete(pathFor(id)).send(token)).status, 200)
  const after = await read()
  t.truthy(after.withdrawnAt)
  t.is(after.processingStatus, 'WITHDRAWN')
  t.is(after.processingEvents.length, 1)
  t.is(after.withdrawnByUserId, owner.id)
  t.is(after.receipts.length, before.receipts.length)
  t.is(after.source.chunks.length, 0)
  t.is((await actor.get(pathFor(id) + '/quick')).status, 409)
})

integration('prendre la place du déclarant respecte ses droits et trace l’admin lors de la correction et du retrait', async t => {
  const {owner, entry} = await fixture()
  const id = await newReading(t, api(owner), entry, '10', 100)
  const {admin, direct, asUser, withToken} = await adminSession(t)
  const acting = await asUser(owner)
  const outsider = await asUser(await declarant())
  const service = await prisma.serviceAccount.create({data: {name: 'Saisie machine synthétique'}})
  const machine = withToken((await createServiceAccountImpersonationToken(service.id, owner.id)).token)
  const path = pathFor(id) + '/quick'
  const editable = await acting.get(path)
  t.is(editable.status, 200)
  const edit = {revision: 0, measurementType: 'INDEX', readingDate: '2026-01-10',
    entries: [{...entry, id: editable.body.data.entries[0].id, value: 110}]}
  const preview = await acting.post(path + '/preview').send(edit)
  t.is(preview.status, 200)
  const payload = {...edit, previewToken: preview.body.data.previewToken}
  for (const other of [direct, outsider, machine]) {
    t.is((await other.get(path)).status, 403)
    t.is((await other.post(path + '/preview').send(edit)).status, 403)
    t.is((await other.patch(path).send(payload)).status, 403)
    t.is((await previewFor(other, id)).status, 403)
    t.is((await other.delete(pathFor(id)).send({previewToken: payload.previewToken})).status, 403)
  }
  const source = await prisma.source.findUniqueOrThrow({where: {declarationId: id}})
  await prisma.source.update({where: {id: source.id}, data: {metadata: {...source.metadata, collectionCampaignId: randomUUID()}}})
  t.is((await acting.get(path)).status, 404)
  t.is((await previewFor(acting, id)).status, 404)
  await prisma.source.update({where: {id: source.id}, data: {metadata: source.metadata}})
  await prisma.declaration.update({where: {id}, data: {dataSourceType: 'API'}})
  t.is((await acting.get(path)).status, 404)
  t.is((await previewFor(acting, id)).status, 404)
  await prisma.declaration.update({where: {id}, data: {dataSourceType: 'MANUAL'}})
  t.is((await api(owner).patch(path).send(payload)).status, 409)
  t.is((await acting.patch(path).send(payload)).status, 200)
  const withdrawn = await previewFor(acting, id)
  t.is(withdrawn.status, 200)
  const token = {previewToken: withdrawn.body.data.previewToken}
  t.is((await api(owner).delete(pathFor(id)).send(token)).status, 409)
  t.is((await acting.delete(pathFor(id)).send(token)).status, 200)
  t.is((await acting.delete(pathFor(id)).send(token)).status, 200)
  t.is((await outsider.delete(pathFor(id)).send(token)).status, 403)
  t.is((await acting.get(path)).status, 409)
  const saved = await prisma.declaration.findUniqueOrThrow({where: {id}, include: {processingEvents: {where: {status: 'WITHDRAWN'}}}})
  t.like(saved, {withdrawnByUserId: admin.id, createdByDeclarantUserId: owner.id, declarantUserId: owner.id})
  t.is(saved.processingEvents.length, 1)
  t.like(saved.processingEvents[0], {createdByUserId: admin.id, metadata: {effectiveUserId: owner.id}})
  const revisions = await prisma.quickDeclarationRevision.findMany({where: {declarationId: id}, orderBy: {revision: 'asc'}})
  t.deepEqual(revisions.map(r => [r.actorUserId, r.effectiveUserId]), [[admin.id, owner.id], [admin.id, owner.id]])
  const events = await Promise.all(['DECLARATION.QUICK_UPDATED', 'DECLARATION.DELETED'].map(action => completedAuditEvent(id, action)))
  t.true(events.every(e => e.actorUserId === admin.id && e.effectiveUserId === owner.id))
})

integration('un dépôt retiré perd immédiatement ses liens et sa purge peut être rejouée après une panne', async t => {
  const {owner, collector, entry} = await fixture()
  const storageKey = 'withdrawal-test/' + randomUUID()
  const file = await prisma.declaration.create({data: {code: randomUUID().slice(0, 6), type: 'template-file', dataSourceType: 'SPREADSHEET',
    waterWithdrawalType: 'WITHDRAWAL', declarantUserId: owner.id, createdByDeclarantUserId: collector.id,
    files: {create: {filename: 'mes-volumes.xlsx', storageKey, type: 'application/octet-stream'}}}})
  const delegated = api(collector)
  const {admin, direct, asUser} = await adminSession(t)
  const acting = await asUser(collector)
  for (const other of [api(owner), direct, await asUser(owner), api(collector, true), api(await declarant())]) {
    t.is((await previewFor(other, file.id)).status, 403)
  }
  t.is((await direct.delete('/admin' + pathFor(file.id))).status, 404)
  const preview = await previewFor(acting, file.id)
  t.is(preview.status, 200, JSON.stringify(preview.body))
  t.deepEqual(preview.body.data.files, ['mes-volumes.xlsx'])
  const token = {previewToken: preview.body.data.previewToken}
  await prisma.declarantCollecteurExploitation.deleteMany({where: {exploitationId: entry.exploitationId, collecteurUserId: collector.id}})
  t.is((await acting.delete(pathFor(file.id)).send(token)).status, 403)
  await prisma.declarantCollecteurExploitation.create({data: {exploitationId: entry.exploitationId, collecteurUserId: collector.id}})
  const result = await acting.delete(pathFor(file.id)).send(token)
  t.is(result.status, 200, JSON.stringify(result.body))
  t.is(await prisma.declarationFile.count({where: {declarationId: file.id}}), 0)
  t.like(await prisma.source.findUniqueOrThrow({where: {declarationId: file.id}}), {metadata: {withdrawn: true}})
  const event = await prisma.declarationProcessingEvent.findFirstOrThrow({where: {declarationId: file.id, status: 'WITHDRAWN'}})
  t.deepEqual(event.metadata.files, ['mes-volumes.xlsx'])
  t.is(event.createdByUserId, admin.id)
  t.is(event.metadata.effectiveUserId, collector.id)
  const audit = await completedAuditEvent(file.id, 'DECLARATION.DELETED')
  t.like(audit, {actorUserId: admin.id, effectiveUserId: collector.id})
  t.like(await prisma.declaration.findUniqueOrThrow({where: {id: file.id}}), {
    withdrawnByUserId: admin.id, createdByDeclarantUserId: collector.id, declarantUserId: owner.id
  })
  const outsider = api(await declarant())
  t.is((await outsider.get(pathFor(file.id))).status, 404)
  for (const viewer of [api(owner), delegated]) {
    const history = await viewer.get(pathFor(file.id))
    t.is(history.status, 200)
    t.is(history.body.data.processingStatus, 'WITHDRAWN')
    t.deepEqual(history.body.data.files, [])
    t.deepEqual(history.body.data.processingEvents.map(item => item.metadata), [{files: ['mes-volumes.xlsx']}])
    t.false(JSON.stringify(history.body.data).includes(storageKey))

    const feed = await viewer.get('/declarations/me/feed').query({declarationCode: file.code})
    t.is(feed.status, 200)
    t.is(feed.body.data[0].declaration.withdrawnAt, history.body.data.withdrawnAt)
    t.is(feed.body.data[0].source, null)
  }
  t.truthy(await prisma.withdrawnDeclarationFile.findUnique({where: {storageKey}}))
  const deleted = []
  await purgeWithdrawnFiles({keys: [storageKey], storage: {async deleteObject(key) { deleted.push(key) }}})
  t.deepEqual(deleted, [storageKey])
  t.is(await prisma.withdrawnDeclarationFile.count({where: {storageKey}}), 0)
})

integration('retirer un fichier rétablit le volume entre deux index et préserve les autres exploitations du point', async t => {
  const {owner, entry} = await fixture()
  const actor = api(owner)
  await newReading(t, actor, entry, '01', 10)
  const secondOwner = await declarant()
  const secondSite = await prisma.declarantPointPrelevement.create({data: {declarantUserId: secondOwner.id,
    pointPrelevementId: entry.pointPrelevementId, usageId: entry.usageId}})
  const otherEntry = {...entry, exploitationId: secondSite.id}
  const otherActor = api(secondOwner)
  await newReading(t, otherActor, otherEntry, '01', 100)
  await newReading(t, otherActor, otherEntry, '20', 120)
  const unrelated = () => prisma.chunkValue.findMany({where: {chunk: {exploitationId: secondSite.id}, valueKind: 'COMPUTED'},
    select: {id: true, value: true}})
  const initial = await unrelated()
  t.is(initial.length, 1)
  const day = value => new Date('2026-01-' + value)
  const file = await prisma.declaration.create({data: {
    code: randomUUID().slice(0, 6), type: 'template-file', dataSourceType: 'SPREADSHEET', waterWithdrawalType: 'WITHDRAWAL',
    declarantUserId: owner.id, createdByDeclarantUserId: owner.id,
    files: {create: {filename: 'volume.csv', storageKey: 'withdrawal-test/' + randomUUID(), type: 'text/csv'}},
    source: {create: {type: 'DECLARATION', status: 'COMPLETED', chunks: {create: {
      ...entry, preleveurUserId: owner.id, instructionStatus: 'VALIDATED', minDate: day('06'), maxDate: day('09'),
      chunkValues: {create: {metricTypeCode: 'volume', frequency: '1 day', unit: 'm³', value: 42, periodStart: day('06'), periodEnd: day('10')}}
    }}}}
  }})
  await newReading(t, actor, entry, '20', 30)
  const preview = await previewFor(actor, file.id)
  t.is(preview.status, 200, JSON.stringify(preview.body))
  t.is(preview.body.data.measurements, 1)
  t.true(preview.body.data.changes.some(change => change.before === 42 && change.after === null))
  t.true(preview.body.data.changes.some(change => change.before === null && change.after === 20))
  const result = await actor.delete(pathFor(file.id)).send({previewToken: preview.body.data.previewToken})
  t.is(result.status, 200, JSON.stringify(result.body))
  t.deepEqual(await unrelated(), initial)
})
