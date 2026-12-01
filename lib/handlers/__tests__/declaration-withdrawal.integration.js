/* eslint-disable no-await-in-loop -- Requests exercise successive readings of the same meter. */
import {randomUUID} from 'node:crypto'
import process from 'node:process'
import test from 'ava'
import express from 'express'
import request from 'supertest'
import {prisma} from '../../../db/prisma.js'
import {createRoutes} from '../../routes.js'
import {purgeWithdrawnFiles} from '../../services/withdrawn-declaration-files.js'
import {requireDisposableDatabase} from '../../util/test-helpers/disposable-database.js'

const enabled = process.env.METER_INTEGRATION_TESTS === '1'
const integration = enabled ? test.serial : test.skip
test.before(() => { if (enabled) requireDisposableDatabase() })
test.after.always(async () => { await prisma.$disconnect(); await globalThis.pgPool?.end() })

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

integration('un dépôt retiré perd immédiatement ses liens et sa purge peut être rejouée après une panne', async t => {
  const {owner, collector, entry} = await fixture()
  const storageKey = 'withdrawal-test/' + randomUUID()
  const file = await prisma.declaration.create({data: {code: randomUUID().slice(0, 6), type: 'template-file', dataSourceType: 'SPREADSHEET',
    waterWithdrawalType: 'WITHDRAWAL', declarantUserId: owner.id, createdByDeclarantUserId: collector.id,
    files: {create: {filename: 'mes-volumes.xlsx', storageKey, type: 'application/octet-stream'}}}})
  const delegated = api(collector)
  const admin = api(await prisma.user.create({data: {role: 'ADMIN'}}))
  for (const other of [api(owner), admin, api(collector, true), api(await declarant())]) {
    t.is((await previewFor(other, file.id)).status, 403)
  }
  t.is((await admin.delete('/admin' + pathFor(file.id))).status, 404)
  const preview = await previewFor(delegated, file.id)
  t.is(preview.status, 200, JSON.stringify(preview.body))
  t.deepEqual(preview.body.data.files, ['mes-volumes.xlsx'])
  const token = {previewToken: preview.body.data.previewToken}
  await prisma.declarantCollecteurExploitation.deleteMany({where: {exploitationId: entry.exploitationId, collecteurUserId: collector.id}})
  t.is((await delegated.delete(pathFor(file.id)).send(token)).status, 403)
  await prisma.declarantCollecteurExploitation.create({data: {exploitationId: entry.exploitationId, collecteurUserId: collector.id}})
  const result = await delegated.delete(pathFor(file.id)).send(token)
  t.is(result.status, 200, JSON.stringify(result.body))
  t.is(await prisma.declarationFile.count({where: {declarationId: file.id}}), 0)
  t.like(await prisma.source.findUniqueOrThrow({where: {declarationId: file.id}}), {metadata: {withdrawn: true}})
  const event = await prisma.declarationProcessingEvent.findFirstOrThrow({where: {declarationId: file.id, status: 'WITHDRAWN'}})
  t.deepEqual(event.metadata.files, ['mes-volumes.xlsx'])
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
  t.true(preview.body.data.changes.some(change => change.before === 42 && change.after === null))
  t.true(preview.body.data.changes.some(change => change.before === null && change.after === 20))
  const result = await actor.delete(pathFor(file.id)).send({previewToken: preview.body.data.previewToken})
  t.is(result.status, 200, JSON.stringify(result.body))
  t.deepEqual(await unrelated(), initial)
})
