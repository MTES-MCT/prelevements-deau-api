import {nativeRecoveryId} from '../declaration-importer/native-overlap-recovery.js'
import createHttpError from 'http-errors'
import {getDeclarantZoneIds, getPermissionZoneIdsForUser} from './zone-permissions.js'

export const VERIFICATION_STATUSES = ['NON_VERIFIE', 'A_CLARIFIER', 'VERIFIE']

const currentFields = {
  id: true, verificationRevision: true, verificationStatus: true, withdrawnAt: true, importSourceId: true
}
const historyFields = {
  id: true, revision: true, action: true, previousStatus: true, status: true,
  author: true, note: true, occurredAt: true, createdAt: true, origin: true
}

function stale() {
  return createHttpError(409, 'La vérification a été modifiée. Actualisez la déclaration avant de réessayer.')
}

// Never infer permission on a whole dossier from the subset of chunks visible
// in the agent's detail response, or from the collector's other establishments.
export async function verificationAccess(client, user, declarationId) {
  if (user.role === 'ADMIN') return {canRead: true, canVerify: true}
  const denied = {canRead: false, canVerify: false}
  if (user.role !== 'INSTRUCTOR') return denied
  const [read, write] = await Promise.all(['declaration.detail.read', 'declaration.instruct']
    .map(permission => getPermissionZoneIdsForUser(user, permission, {client})))
  if (!read.length) return denied
  const declaration = await client.declaration.findUnique({
    where: {id: declarationId},
    select: {declarantUserId: true, importSourceId: true, source: {select: {chunks: {select: {pointPrelevementId: true}}}}}
  })
  if (!declaration) return denied
  const points = new Set(declaration.source?.chunks.map(chunk => chunk.pointPrelevementId))
  const unmatched = points.delete(null) || !points.size
  const links = points.size ? await client.pointPrelevementZone.findMany({
    where: {pointPrelevementId: {in: [...points]}, zoneId: {in: read}},
    select: {pointPrelevementId: true, zoneId: true}
  }) : []
  const ownerZones = unmatched ? await unmatchedZones(client, declarationId, declaration) : []
  const covers = zones => (!unmatched || ownerZones.some(zone => zones.includes(zone)))
    && new Set(links.filter(link => zones.includes(link.zoneId)).map(link => link.pointPrelevementId)).size === points.size
  return {canRead: covers(read), canVerify: covers(write.filter(zone => read.includes(zone)))}
}

async function unmatchedZones(client, declarationId, declaration) {
  // A preleveur can be active in several territories. For unlinked historical
  // measurements the DN territory, when known, is authoritative.
  if (declaration.importSourceId?.startsWith('reunion:DN:')) {
    const record = await client.externalDeclarationRecord.findUnique({where: {declarationId}, select: {zoneId: true}})
    if (record) return [record.zoneId]
  }
  return getDeclarantZoneIds(declaration.declarantUserId, {client})
}

// The initial en_construction is the applicant's draft. Only a return
// from en_instruction documents a request for clarification. DN can also
// reopen an accepted dossier. Keep all earlier dated decisions from the
// stored source, without granting them a PE revision or changing undo.
export function priorDnDecisions(treatments, imports) {
  if (!Array.isArray(treatments) || !imports.length) return []
  const latest = imports[0]
  if (!latest.occurredAt) return []
  const key = e => [e.status, +new Date(e.occurredAt)].join(':')
  const seen = new Set(imports.map(key))
  const decisions = []
  let previousState
  for (const step of treatments) {
    const status = step?.state === 'accepte' ? 'VERIFIE'
      : step?.state === 'en_construction' && previousState === 'en_instruction' ? 'A_CLARIFIER' : null
    previousState = step?.state
    if (!status || !step.dateTraitement) continue
    const occurredAt = new Date(step.dateTraitement)
    if (!Number.isFinite(+occurredAt) || occurredAt >= new Date(latest.occurredAt)) continue
    const identity = key({status, occurredAt})
    if (seen.has(identity)) continue
    seen.add(identity)
    decisions.push({id: nativeRecoveryId('dn-history', latest.id + ':' + identity),
      action: 'IMPORT', origin: 'DN', status, occurredAt, createdAt: latest.createdAt,
      author: step.emailAgentTraitant?.trim() || null, note: null})
  }
  return decisions.sort((a, b) => b.occurredAt - a.occurredAt)
}

async function currentVerification(client, declarationId) {
  const result = await client.declaration.findUniqueOrThrow({
    where: {id: declarationId},
    select: {
      verificationRevision: true,
      verificationStatus: true,
      verificationEvents: {select: historyFields, orderBy: {revision: 'desc'}}
    }
  })
  const imports = result.verificationEvents.filter(e => e.origin === 'DN' && e.action === 'IMPORT')
  if (!imports.length) return result
  const [record] = await client.$queryRaw`
    SELECT payload #> '{rawDossier,traitements}' AS treatments
    FROM "ExternalDeclarationRecord"
    WHERE "declarationId" = ${declarationId}::uuid AND provider = 'DN' AND "externalId" LIKE '80149:%'
  `
  const earlier = priorDnDecisions(record?.treatments, imports)
  return {...result, verificationEvents: [...result.verificationEvents, ...earlier]}
}

export async function loadVerificationDetail(client, user, declarationId) {
  const {canRead, canVerify} = await verificationAccess(client, user, declarationId)
  if (!canRead) return {canVerify: false}
  return {...await currentVerification(client, declarationId), canVerify}
}

async function appendEvent(tx, declaration, event) {
  const {id, verificationRevision, verificationStatus} = declaration
  const changed = await tx.declaration.updateMany({
    where: {id, verificationRevision, withdrawnAt: null},
    data: {verificationStatus: event.status, verificationRevision: {increment: 1}}
  })
  if (!changed.count) throw stale()
  await tx.declarationVerificationEvent.create({data: {
    declarationId: id, revision: verificationRevision + 1, previousStatus: verificationStatus, ...event
  }})
}

// Called inside the same transaction as the historical import. An agent's
// local decision always takes precedence, including an explicit cancellation.
export async function importDeclarationVerification(tx, {
  declarationId, status, author, occurredAt, externalId, sourceHash, batchId
}) {
  const declaration = await tx.declaration.findUniqueOrThrow({where: {id: declarationId}, select: currentFields})
  if (!externalId || declaration.importSourceId !== `reunion:DN:${externalId}` || !VERIFICATION_STATUSES.includes(status)) {
    throw new Error('Dossier ou statut de vérification DN incohérent.')
  }
  if (declaration.withdrawnAt) return false
  const last = await tx.declarationVerificationEvent.findFirst({
    where: {declarationId, action: {not: 'NOTE'}}, orderBy: {revision: 'desc'},
    select: {origin: true, status: true, author: true, occurredAt: true}
  })
  if (last?.origin === 'PE') return false
  const effective = occurredAt ? new Date(occurredAt) : null
  const label = author?.trim() || null
  if (last?.status === status && last.author === label && last.occurredAt?.getTime() === effective?.getTime()) return false
  await appendEvent(tx, declaration, {
    status, action: 'IMPORT', origin: 'DN', externalId, sourceHash, batchId, author: label, occurredAt: effective
  })
  return true
}

// Only called after a confirmed change to the actual readings, under the
// declaration lock. Previews and no-op edits do not affect the verification.
export async function resetQuickVerification(tx, declaration, actor) {
  if (declaration.verificationStatus !== 'VERIFIE') return
  await appendEvent(tx, declaration, {
    status: 'NON_VERIFIE', action: 'RESET', origin: 'PE', authorUserId: actor.id,
    author: [actor.firstName, actor.lastName].filter(Boolean).join(' ') || actor.email || null, occurredAt: new Date()
  })
}

async function nextStatus(tx, declaration, action) {
  if (action === 'NOTE') return declaration.verificationStatus
  if (action === 'UNDO') {
    if (declaration.verificationStatus !== 'VERIFIE') throw stale()
    const previous = await tx.declarationVerificationEvent.findFirst({
      where: {declarationId: declaration.id, status: 'VERIFIE', previousStatus: {not: 'VERIFIE'}},
      orderBy: {revision: 'desc'}, select: {previousStatus: true}
    })
    return previous?.previousStatus ?? 'NON_VERIFIE'
  }
  const status = action === 'VERIFY' ? 'VERIFIE' : 'A_CLARIFIER'
  if (declaration.verificationStatus === status) throw stale()
  return status
}

export async function changeVerification(tx, {user, declarationId, action, revision, note}) {
  if (!(await verificationAccess(tx, user, declarationId)).canVerify) {
    throw createHttpError(403, 'Vous ne disposez pas des droits sur l’ensemble de la déclaration.')
  }
  const declaration = await tx.declaration.findUnique({where: {id: declarationId}, select: currentFields})
  if (!declaration) throw createHttpError(404, 'Déclaration introuvable.')
  if (declaration.withdrawnAt) throw createHttpError(409, 'Cette déclaration a été retirée.')
  if (revision !== declaration.verificationRevision) throw stale()
  const status = await nextStatus(tx, declaration, action)
  await appendEvent(tx, declaration, {
    status, action, note: note || null, origin: 'PE', authorUserId: user.id,
    author: [user.firstName, user.lastName].filter(Boolean).join(' ') || user.email || null, occurredAt: new Date()
  })
  if (status !== declaration.verificationStatus && declaration.importSourceId?.startsWith('reunion:DN:')) {
    const {reconcileDeclarationConflicts} = await import('./declaration-conflicts.js')
    await reconcileDeclarationConflicts(tx, declarationId)
  }
  return currentVerification(tx, declarationId)
}
