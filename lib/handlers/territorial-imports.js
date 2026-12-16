import process from 'node:process'
import {Buffer} from 'node:buffer'
import {createHmac, timingSafeEqual} from 'node:crypto'
import createHttpError from 'http-errors'
import {prisma} from '../../db/prisma.js'
import {addAuditMetadata} from '../audit/context.js'
import {discoverSites, withSharedSiretCodes} from '../../scripts/gidaf-pdo/discovery.js'
import {reconcileGidafSite, volumeImpact, volumeImpactByFlow} from '../../scripts/gidaf-pdo/storage.js'
import {validateSiteQuery, validateTerritorialIngestion} from '../validation/territorial-imports.js'

const denied = () => createHttpError(403, 'Import non autorisé pour ce compte, cet établissement ou cette zone.')
const ticketLifetime = 24 * 60 * 60 * 1000

function permissions(accountId, env) {
  if (!accountId) throw createHttpError(401, 'Compte de service requis.')
  const scopes = JSON.parse(env.GIDAF_PDO_SCOPES || '{}')
  if (!scopes || !Object.hasOwn(scopes, accountId) || !Array.isArray(scopes[accountId]) || !scopes[accountId].length) throw denied()
  if (Buffer.byteLength(env.GIDAF_PDO_TICKET_SECRET ?? '') < 32) throw createHttpError(503, 'Configuration des imports territoriaux incomplète.')
  return {zones: scopes[accountId], secret: env.GIDAF_PDO_TICKET_SECRET}
}

function assertZone(zones, zone) {
  if (!zones.includes(zone.id) && !zones.includes(zone.code)) throw denied()
}

function signature(data, secret) {
  return createHmac('sha256', secret).update('territorial-imports/gidaf-pdo/v1:').update(data).digest('base64url')
}

function signTicket(payload, secret) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${encoded}.${signature(encoded, secret)}`
}

function readTicket(ticket, secret) {
  if (typeof ticket !== 'string' || ticket.length > 12_000) throw denied()
  const parts = ticket.split('.')
  if (parts.length !== 2 || !/^[\w-]{43}$/u.test(parts[1])) throw denied()
  const [encoded, supplied] = parts
  if (!timingSafeEqual(Buffer.from(supplied), Buffer.from(signature(encoded, secret)))) throw denied()
  return JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
}

function publicIssues(result) {
  // Identities and values of existing PE records do not belong in the machine response.
  const issues = result.issues.map(({code, message, point, row}) => ({code, message, point, row}))
  const conflicts = new Map()
  for (const {action, reason, point} of result.measures) {
    if (action !== 'blocked' || !reason) continue
    const key = JSON.stringify([reason, point])
    const conflict = conflicts.get(key) ?? {code: reason, point, count: 0}
    conflict.count++
    conflicts.set(key, conflict)
  }
  return [...issues, ...conflicts.values()]
}

export async function listTerritorialSites(accountId, query, {env = process.env, client = prisma, discover = discoverSites, now = Date.now} = {}) {
  const {zones, secret} = permissions(accountId, env)
  const {zone: identifier} = validateSiteQuery(query)
  const authorizeZone = zone => assertZone(zones, zone)
  const inventory = await discover(client, identifier, {authorizeZone})
  const {id, code} = inventory.zone
  authorizeZone(inventory.zone)
  const expiresAt = now() + ticketLifetime
  const sites = withSharedSiretCodes(inventory.sites).map(({sharedSiretCodes, ...site}) => ({
    ...site, ticket: signTicket({accountId, zone: {id, code}, site: {...site, hasSharedSiret: sharedSiretCodes.length > 1}, expiresAt}, secret)
  }))
  return {...inventory, sites}
}

export async function ingestTerritorialSite(accountId, ticket, input, {env = process.env, client = prisma, reconcile = reconcileGidafSite, now = Date.now} = {}) {
  const {zones, secret} = permissions(accountId, env)
  const signed = readTicket(ticket, secret)
  if (signed.accountId !== accountId || signed.expiresAt <= now()) throw denied()
  assertZone(zones, signed.zone)
  if (input?.zone !== signed.zone.id && input?.zone !== signed.zone.code) throw denied()
  const {workbook, year, status, dryRun} = validateTerritorialIngestion(input)
  if (workbook && workbook.code !== signed.site.code) throw createHttpError(422, 'Code établissement différent de celui de l’inventaire.')
  const result = await reconcile(client, {site: signed.site, workbook, year, zoneId: signed.zone.id, apply: !dryRun, verifySiteLocation: true})
  return {code: signed.site.code, year, status, dryRun, counts: result.counts, volumeImpact: volumeImpact(result.measures),
    volumeImpactByFlow: volumeImpactByFlow(result.measures), issues: publicIssues(result)}
}

export async function listTerritorialSitesHandler(req, res) {
  res.set('Cache-Control', 'no-store').json(await listTerritorialSites(req.serviceAccount?.id, req.query))
}

export async function ingestTerritorialSiteHandler(req, res) {
  if (!req.is('application/json')) throw createHttpError(415, 'Un document JSON normalisé est requis.')
  const result = await ingestTerritorialSite(req.serviceAccount?.id, req.get('X-Gidaf-Site-Ticket'), req.body)
  addAuditMetadata(req, {dryRun: result.dryRun, year: result.year, establishmentCode: result.code})
  res.json(result)
}
