import {randomInt, randomUUID} from 'node:crypto'
import process from 'node:process'
import test from 'ava'
import express from 'express'
import requestApi from 'supertest'
import {createRoutes} from '../../routes.js'
import {createServiceAccountAccessToken} from '../../models/service-account-token.js'
import {prisma, pgPool} from '../../../db/prisma.js'
import {requireDisposableDatabase} from '../../util/test-helpers/disposable-database.js'
import {listTerritorialSites, ingestTerritorialSite} from '../territorial-imports.js'
import {validateTerritorialIngestion} from '../../validation/territorial-imports.js'

const code = '0000001234'
const site = {code, name: 'Établissement test', siret: null, longitude: 1.5, latitude: 1.5}
const zone = {id: randomUUID(), code: 'sage-test', type: 'SAGE', name: 'Zone test'}
const account = randomUUID()
const env = {GIDAF_PDO_SCOPES: JSON.stringify({[account]: [zone.code]}), GIDAF_PDO_TICKET_SECRET: 'test'.repeat(12)}
const query = {provider: 'gidaf-pdo', zone: zone.code}
const request = {...query, year: 2026, status: 'no-analysis'}
const instant = () => Date.UTC(2026, 0, 1)
const options = {env, now: instant, discover: async (_db, _identifier, {authorizeZone}) => {
  authorizeZone(zone)
  return {zone, sites: [site], departments: ['01'], issues: []}
}}
const measure = {type: 'volume', unit: 'm3', start: '2026-01-01', end: '2026-01-31', value: 12.5}
function payload() {
  const point = {name: 'Prise', flowType: 'PRELEVEMENT', nature: 'AEP', waterBodyType: null, longitude: 1, latitude: 1,
    identifiers: {codeAIOT: code}, reliable: true, measures: [{...measure}], detail: []}
  return {...request, status: 'ok', workbook: {code, name: site.name, siret: null, issues: [], points: [point]}}
}
const status = async (t, promise, errorCode) => t.is((await t.throwsAsync(promise)).status, errorCode)

test('la provenance de moyenne journalière est réservée aux volumes de rejet du jour couvert', t => {
  const body = payload()
  const point = body.workbook.points[0]
  point.flowType = 'REJET'
  const row = {...measure, end: measure.start, dailyRatePeriod: {start: measure.start, end: '2026-01-31'}}
  point.measures = [row]
  t.notThrows(() => validateTerritorialIngestion(body))
  for (const change of [{end: '2026-01-02'}, {type: 'index', meter: 'M'}, {dailyRatePeriod: {start: '2026-01-02', end: '2026-01-31'}},
    {dailyRatePeriod: {start: '2025-12-31', end: '2026-01-31'}}, {dailyRatePeriod: {start: '2026-02-31', end: '2026-01-31'}}]) {
    point.measures = [{...row, ...change}]
    t.is(t.throws(() => validateTerritorialIngestion(body)).status, 422)
  }
  point.measures = [row]
  point.flowType = 'PRELEVEMENT'
  t.is(t.throws(() => validateTerritorialIngestion(body)).status, 422)
})

test('un ticket lie le compte, le site et la zone et expire ; une révocation est immédiate', async t => {
  const other = randomUUID()
  const competing = {...options, env: {...env, GIDAF_PDO_SCOPES: JSON.stringify({[account]: [zone.code], [other]: [zone.id]})}}
  const {sites: [{ticket}]} = await listTerritorialSites(account, query, options)
  await status(t, listTerritorialSites(other, query, options), 403)
  await status(t, ingestTerritorialSite(other, ticket, request, competing), 403)
  await status(t, ingestTerritorialSite(account, ticket, {...request, zone: 'other'}, options), 403)
  await status(t, ingestTerritorialSite(account, ticket, request, {...options, now: () => instant() + 86_400_000}), 403)
  await status(t, ingestTerritorialSite(account, ticket, request, {...options, env: {...env, GIDAF_PDO_SCOPES: '{}'}}), 403)
  await status(t, ingestTerritorialSite(account, ticket.replace(/^./u, 'X'), request, options), 403)
  await status(t, listTerritorialSites(null, query, options), 401)
})

test('le compte de service simule par défaut ; seul un fichier normalisé ou une absence reconnue est accepté', async t => {
  const {sites: [{ticket}]} = await listTerritorialSites(account, query, options)
  const seen = []
  const ingest = body => ingestTerritorialSite(account, ticket, body, {...options, reconcile: async (_client, input) => {
    seen.push(input)
    return {counts: {measures: {created: 1}}, measures: [{metric: 'volume', action: 'created', gidafValue: '12.5', peValues: []}], issues: []}
  }})
  await ingest(request)
  await ingest({...request, status: 'unknown-site'})
  const result = await ingest({...payload(), zone: zone.id, dryRun: false})
  t.is(result.code, code)
  t.deepEqual(result.volumeImpact, {incoming: 12.5, replaced: 0, difference: 12.5})
  t.deepEqual(seen.map(input => [input.site.code, input.zoneId, input.apply, input.verifySiteLocation]), [
    [code, zone.id, false, true], [code, zone.id, false, true], [code, zone.id, true, true]
  ])
  await status(t, ingest({...request, status: 'error'}), 422)
  await status(t, ingest({...request, workbook: payload().workbook}), 422)
  await status(t, ingest({...request, status: 'ok'}), 422)
  const different = payload()
  different.workbook.code = '0000005678'
  different.workbook.points[0].identifiers.codeAIOT = different.workbook.code
  await status(t, ingest(different), 422)
  t.is(seen.length, 3)
})

test('les mesures normalisées sont datées dans l’année, par compteur et sans recouvrement', t => {
  const check = (change, statusCode = 422) => {
    const data = payload()
    change(data.workbook.points[0], data)
    if (statusCode === 200) t.notThrows(() => validateTerritorialIngestion(data))
    else t.is(t.throws(() => validateTerritorialIngestion(data)).status, statusCode)
  }
  check(p => {p.measures[0].start = '2025-01-01'})
  check(p => {p.measures[0].end = '2026-02-31'})
  check(p => {p.measures[0].value = -1})
  check(p => {p.measures[0].unit = 'm3/j'})
  check(p => {p.measures[0].type = 'index'})
  check(p => {p.measures.push({...measure})})
  check(p => {p.identifiers.codeAIOT = '0000000000'})
  check(p => {p.latitude = null})
  check((p, data) => data.workbook.points.push({...p}))
  check(p => {p.measures = [{...measure, type: 'index', end: measure.start, meter: 'M123', value: 0}]}, 200)
})

const integration = process.env.GIDAF_INTEGRATION_TESTS === '1' ? test.serial : test.skip
integration('le périmètre est revérifié en base avant chaque import et la simulation n’écrit aucune fiche', async t => {
  requireDisposableDatabase()
  const zoneCode = `gidaf-test-${randomUUID()}`
  const ownZone = {...zone, id: randomUUID(), code: zoneCode}
  const ownSite = {...site, code: String(randomInt(8_000_000_000, 9_000_000_000))}
  const before = await prisma.externalReference.count({where: {provider: 'gidaf-pdo', externalId: ownSite.code}})
  const departmentId = randomUUID()
  const previous = {GIDAF_PDO_SCOPES: process.env.GIDAF_PDO_SCOPES, GIDAF_PDO_TICKET_SECRET: process.env.GIDAF_PDO_TICKET_SECRET}
  const originalFetch = globalThis.fetch
  await prisma.serviceAccount.create({data: {id: account, name: 'Test import territorial'}})
  try {
    await prisma.$executeRaw`INSERT INTO "Zone" (id, name, code, type, coordinates, "updatedAt") VALUES
      (${ownZone.id}::uuid, ${zoneCode}, ${zoneCode}, 'SAGE', ST_Multi(ST_MakeEnvelope(1,1,2,2,4326)), now()),
      (${departmentId}::uuid, 'Département test', 'dep-996', 'DEPARTEMENT', ST_Multi(ST_MakeEnvelope(1,1,2,2,4326)), now())`
    Object.assign(process.env, env, {GIDAF_PDO_SCOPES: JSON.stringify({[account]: [ownZone.id]})})
    const app = express()
    app.use(express.json(), createRoutes())
    app.use((err, _req, res, _next) => res.status(err.status || 500).json({message: err.message}))
    const api = requestApi(app)
    const {token} = await createServiceAccountAccessToken(account, null)
    const path = '/service-accounts/territorial-imports/'
    t.is((await api.get(path + 'sites').query({...query, zone: zoneCode})).status, 401)
    const calls = []
    globalThis.fetch = async url => {
      calls.push(url)
      return Response.json({page: 1, total_pages: 1, results: 1, data: [{codeAIOT: ownSite.code, raisonSociale: ownSite.name, longitude: 1.5, latitude: 1.5}]})
    }
    const inventory = await api.get(path + 'sites').auth(token, {type: 'bearer'}).query({...query, zone: zoneCode})
    t.is(inventory.status, 200, inventory.body.message)
    const {ticket} = inventory.body.sites[0]
    const submit = body => api.post(path + 'ingestions').auth(token, {type: 'bearer'}).set('X-Gidaf-Site-Ticket', ticket).send(body)
    const incoming = payload()
    incoming.zone = zoneCode
    incoming.workbook.code = ownSite.code
    incoming.workbook.points[0].identifiers.codeAIOT = ownSite.code
    const simulation = await submit(incoming)
    t.is(simulation.status, 200, simulation.body.message)
    t.true(simulation.body.dryRun)
    t.deepEqual(simulation.body.counts.establishments, {created: 1})
    t.deepEqual(simulation.body.volumeImpact, {incoming: 12.5, replaced: 0, difference: 12.5})
    t.deepEqual(simulation.body.volumeImpactByFlow, {PRELEVEMENT: {incoming: 12.5, replaced: 0, difference: 12.5}, REJET: {incoming: 0, replaced: 0, difference: 0}})
    t.is(await prisma.externalReference.count({where: {provider: 'gidaf-pdo', externalId: ownSite.code}}), before)
    const apply = () => submit({...request, zone: zoneCode, dryRun: false})
    const replies = await Promise.all([apply(), apply()])
    t.deepEqual(replies.map(r => r.status), [200, 200], replies.map(r => r.body.message).join(' | '))
    t.deepEqual(replies.map(r => Object.keys(r.body.counts.establishments)[0]).sort(), ['created', 'unchanged'])
    await prisma.$executeRaw`UPDATE "Zone" SET coordinates = ST_Multi(ST_MakeEnvelope(3,3,4,4,4326)) WHERE id = ${ownZone.id}::uuid`
    t.is((await submit({...request, zone: zoneCode, dryRun: false})).status, 403)
    t.is(calls.length, 1)
    t.is(calls[0].hostname, 'www.georisques.gouv.fr')
  } finally {
    globalThis.fetch = originalFetch
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    const owner = await prisma.externalReference.findFirst({where: {provider: 'gidaf-pdo', kind: 'DECLARANT', externalId: ownSite.code}})
    if (owner?.declarantUserId) {
      await prisma.externalReference.delete({where: {id: owner.id}})
      await prisma.user.delete({where: {id: owner.declarantUserId}})
    }
    await prisma.zone.deleteMany({where: {id: {in: [ownZone.id, departmentId]}}})
    await prisma.serviceAccount.delete({where: {id: account}})
  }
})
test.after.always(async () => {
  await prisma.$disconnect()
  await pgPool.end()
})
