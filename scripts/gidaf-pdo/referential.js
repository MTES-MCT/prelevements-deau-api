import {createHash} from 'node:crypto'

import {getZoneIdsForCoordinates, refreshPointPrelevementZones} from '../../lib/models/point-prelevement.js'
import {assertExploitationMultiplicity} from '../../lib/services/exploitation-periods.js'

export const provider = 'gidaf-pdo'
const scope = 'national'
const legacyPrefix = 'blv-industriels-icpe-gidaf-'

export function pointSlug(text) {
  return String(text ?? '').normalize('NFD').replaceAll(/\p{M}/gu, '').toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '-').replaceAll(/^-|-$/g, '')
}

// IDs in a simulation are the IDs that will be created on apply, including on another zone's run.
export function importId(...parts) {
  const bytes = createHash('sha256').update(JSON.stringify([provider, ...parts])).digest().subarray(0, 16)
  bytes[6] = (bytes[6] & 15) | 64
  bytes[8] = (bytes[8] & 63) | 128
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function refKey(kind, externalId) { return {provider, scope, kind, externalId} }

async function getRef(tx, key) {
  return tx.externalReference.findUnique({where: {provider_scope_kind_externalId: key}})
}

function blocked(reason, candidates = []) {
  return {action: 'blocked', reason, candidates}
}

async function establishmentCandidates(tx, site, reference) {
  const {code, siret} = site
  const explicitPoint = {OR: [{codeAIOT: code}, {sourceId: {startsWith: `${legacyPrefix}${code}-`}}]}
  return tx.declarant.findMany({where: {OR: [
    ...(reference?.declarantUserId ? [{userId: reference.declarantUserId}] : []),
    ...(siret ? [{siret}] : []), {sourceId: `${provider}:${code}`}, {pointPrelevements: {some: {pointPrelevement: explicitPoint}}}
  ]}, select: {userId: true, sourceId: true, siret: true, socialReason: true, user: {select: {deletedAt: true}}, declarantRole: true,
    externalReferences: {where: {provider, kind: 'DECLARANT'}, select: {externalId: true}},
    pointPrelevements: {where: {pointPrelevement: {OR: [{codeAIOT: {not: null}}, {sourceId: {startsWith: legacyPrefix}}]}},
      select: {pointPrelevement: {select: {codeAIOT: true, sourceId: true}}}}}})
}

function knownSiteCodes(row) {
  const codes = row.externalReferences.map(item => item.externalId)
  if (row.sourceId?.startsWith(`${provider}:`)) codes.push(row.sourceId.slice(provider.length + 1))
  for (const {pointPrelevement: p} of row.pointPrelevements) {
    if (p.codeAIOT) codes.push(p.codeAIOT)
    if (p.sourceId?.startsWith(legacyPrefix)) codes.push(p.sourceId.slice(legacyPrefix.length).split('-')[0])
  }
  return codes
}

function chooseDeclarant(rows, site, ref) {
  const sameCode = rows.filter(row => row.userId === ref?.declarantUserId || knownSiteCodes(row).includes(site.code))
  const unassigned = rows.filter(row => !knownSiteCodes(row).length)
  if (ref && !sameCode.some(row => row.userId === ref.declarantUserId)) return blocked('ESTABLISHMENT_IDENTITY_CONFLICT')
  if (!sameCode.length && unassigned.length && (site.hasSharedSiret || site.sharedSiretCodes?.length > 1)) {
    return blocked('SHARED_SIRET_REQUIRES_MATCH', unassigned.map(row => row.userId))
  }
  const matches = sameCode.length ? sameCode : unassigned
  if (matches.length > 1) return blocked('ESTABLISHMENT_IDENTITY_CONFLICT', matches.map(e => e.userId))
  const existing = matches[0]
  if (!existing) return {}
  const mismatch = existing.user.deletedAt || existing.declarantRole !== 'PRELEVEUR' || (site.siret && existing.siret && site.siret !== existing.siret)
  return mismatch ? blocked('ESTABLISHMENT_IDENTITY_CONFLICT', [existing.userId]) : {existing}
}

async function linkEstablishmentZone(tx, declarantId, zoneId, apply) {
  if (!zoneId) return {}
  const exists = await tx.declarantZone.findUnique({where: {declarantUserId_zoneId: {declarantUserId: declarantId, zoneId}}, select: {id: true}})
  if (!exists && apply) await tx.declarantZone.createMany({data: [{declarantUserId: declarantId, zoneId, source: 'RECONCILIATION'}], skipDuplicates: true})
  return {zoneId, zoneAction: exists ? 'unchanged' : 'created'}
}

function declarantChanges(existing, site) {
  const {code, siret} = site
  const changes = {}
  if (existing && siret && !existing.siret) changes.siret = siret
  if (existing && site.name && (!existing.socialReason || existing.sourceId === `${provider}:${code}`) && existing.socialReason !== site.name) changes.socialReason = site.name
  return changes
}

export async function resolveEstablishment(tx, site, {apply, zoneId}) {
  const {code, siret} = site
  const key = refKey('DECLARANT', code)
  const reference = await getRef(tx, key)
  const info = {code, siret: siret ?? null, name: site.name, declarantId: null}
  const choice = chooseDeclarant(await establishmentCandidates(tx, site, reference), site, reference)
  if (choice.action === 'blocked') return {...info, ...choice}
  const {existing} = choice
  const declarantId = existing?.userId ?? importId('declarant', code)
  const changes = declarantChanges(existing, site)
  const action = !existing ? 'created' : Object.keys(changes).length ? 'updated' : reference ? 'unchanged' : 'matched'
  if (apply && !existing) {
    await tx.user.create({data: {id: declarantId, role: 'DECLARANT', declarant: {create: {
      declarantType: 'LEGAL_PERSON', declarantRole: 'PRELEVEUR', preleveurType: 'ICPE', siret, socialReason: site.name, city: site.commune ?? null,
      sourceId: `${provider}:${code}`, declarationNotificationsEnabled: false
    }}}})
  } else if (apply && action === 'updated') {
    await tx.declarant.update({where: {userId: declarantId}, data: changes})
  }
  if (apply && !reference) await tx.externalReference.create({data: {...key, declarantUserId: declarantId}})
  return {...info, declarantId, action, changes, ...await linkEstablishmentZone(tx, declarantId, zoneId, apply)}
}

const selectPoint = {
  id: true, name: true, sourceId: true, codeAIOT: true, flowType: true, nature: true, codeBSS: true, identifiers: true,
  waterBodyType: true, deletedAt: true, names: true,
  declarants: {select: {id: true, declarantUserId: true, pointPrelevementNameAliases: true}},
  externalReferences: {where: {provider, kind: 'POINT'}, select: {externalId: true}}
}

function sourceLabels(row, code) {
  return [
    row.name, ...(Array.isArray(row.names) ? row.names.map(n => n.value) : []),
    ...row.declarants.flatMap(e => e.pointPrelevementNameAliases),
    ...(row.name.endsWith(` - ${code}`) ? [row.name.split(' - ').slice(0, -2).join(' - ')] : [])
  ].filter(Boolean)
}

function pointLabelMatch(pool, {point, site, declarantId, key, name, duplicatedBss, duplicatedSlug}, ref) {
  const prefix = `${legacyPrefix}${site.code}-`
  const exact = pool.filter(row => row.id === ref?.pointPrelevementId || row.name === name)
  if (exact.length) return {matches: exact}
  const related = pool.filter(row => row.flowType === point.flowType && (row.codeAIOT === site.code || row.sourceId?.startsWith(prefix)
    || row.declarants.some(e => e.declarantUserId === declarantId)))
  const byName = related.filter(row => sourceLabels(row, site.code).includes(point.name))
  if (byName.length) return {matches: byName}
  const slug = pointSlug(point.name)
  const fuzzy = related.filter(row => row.sourceId?.startsWith(`${prefix}${slug}-point-`)
    || sourceLabels(row, site.code).some(alias => pointSlug(alias) === slug))
  if (fuzzy.length) return duplicatedSlug ? blocked('AMBIGUOUS_POINT_LABEL', fuzzy.map(row => row.id)) : {matches: fuzzy}
  const bss = point.identifiers?.codeBSS
  const weak = pool.filter(row => bss && row.codeBSS === bss && row.flowType === point.flowType)
  if (!duplicatedBss && weak.length) return blocked('POINT_BSS_REQUIRES_MATCH', weak.map(row => row.id))
  // In previous imports « Prélèvement eau de ville » may designate the same point as « arrivée eau de ville ».
  // Such a name is a reason for review only. Other, unrelated points may be kilometres apart even at the same plant.
  const descriptiveName = text => pointSlug(text).replace(/^(?:arrivee|prelevement|entree|sortie)-/u, '')
  const possibleAlias = related.filter(row => sourceLabels(row, site.code).some(alias => descriptiveName(alias) === descriptiveName(point.name)))
  return possibleAlias.length ? blocked('POINT_ALIAS_REQUIRES_MATCH', possibleAlias.map(row => row.id)) : {matches: []}
}

function verifyPoint(matches, {site, point, key}, ref) {
  const existing = matches[0]
  if (matches.length > 1 || (ref && existing?.id !== ref.pointPrelevementId)) return blocked('POINT_IDENTITY_CONFLICT', matches.map(row => row.id))
  if (!existing) return {ref}
  if (existing.externalReferences.some(item => item.externalId !== key.externalId)) return blocked('POINT_ALREADY_LINKED_TO_OTHER_KEY', [existing.id])
  if (ref?.metadata?.name && ref.metadata.name !== point.name) return blocked('AMBIGUOUS_POINT_LABEL', [existing.id])
  const bss = point.identifiers?.codeBSS
  const differentCode = (existing.codeAIOT && existing.codeAIOT !== site.code) || (existing.codeBSS && bss && existing.codeBSS !== bss)
  return existing.deletedAt || existing.flowType !== point.flowType || differentCode
    ? blocked('POINT_IDENTITY_CONFLICT', [existing.id]) : {existing, ref}
}

async function findPoint(tx, input) {
  const {point, site, declarantId, key, name} = input
  const ref = await getRef(tx, key)
  const where = {OR: [
    {name}, {codeAIOT: site.code}, {sourceId: {startsWith: `${legacyPrefix}${site.code}-`}}, {declarants: {some: {declarantUserId: declarantId}}},
    ...(ref?.pointPrelevementId ? [{id: ref.pointPrelevementId}] : []), ...(point.identifiers?.codeBSS ? [{codeBSS: point.identifiers.codeBSS}] : [])
  ]}
  const pool = await tx.pointPrelevement.findMany({where, select: selectPoint})
  const result = pointLabelMatch(pool, input, ref)
  if (result.action !== 'blocked') return verifyPoint(result.matches, input, ref)
  if (result.reason === 'POINT_ALIAS_REQUIRES_MATCH' && result.candidates.length === 1 && Number.isFinite(point.longitude) && Number.isFinite(point.latitude)) {
    const coords = await coordinatesOf(tx, {id: result.candidates[0]})
    if (coords) result.distanceMetres = Math.round(distanceMetres(coords, point))
  }
  return result
}

async function coordinatesOf(tx, existing) {
  if (!existing) return null
  const [coords] = await tx.$queryRaw`SELECT ST_X(coordinates) AS lon, ST_Y(coordinates) AS lat FROM "PointPrelevement" WHERE id = ${existing.id}::uuid`
  return coords?.lon == null ? null : coords
}

function distanceMetres(a, b) {
  const rad = Math.PI / 180
  const dLat = (a.lat - b.latitude) * rad
  const dLon = (a.lon - b.longitude) * rad
  const chord = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.latitude * rad) * Math.sin(dLon / 2) ** 2
  return 12_742_000 * Math.asin(Math.min(1, Math.sqrt(chord)))
}

function pointUpdates(point, existing, site, name, owned) {
  const data = {}
  for (const [k, v] of Object.entries({name, codeAIOT: site.code, codeBSS: point.identifiers?.codeBSS,
    nature: point.nature, waterBodyType: point.waterBodyType})) {
    if (v != null && existing[k] !== v && (k === 'name' || existing[k] == null || owned)) data[k] = v
  }
  const sandre = point.identifiers?.codeSANDREMasseDEau
  if (sandre && !existing.identifiers?.codeSANDREMasseDEau) data.identifiers = {...existing.identifiers, codeSANDREMasseDEau: sandre}
  if (data.name) {
    const names = Array.isArray(existing.names) ? existing.names : []
    if (!names.some(n => n.value === existing.name)) data.names = [...names, {value: existing.name, type: 'ancien nom', source: 'Partageons l’eau'}]
  }
  return data
}

function creationData(point, {pointId, name, key, site}) {
  return {id: pointId, name, sourceId: `${provider}:${key.externalId}`, flowType: point.flowType, collectionMode: 'EXTERNAL',
    waterBodyType: point.waterBodyType, nature: point.nature, codeAIOT: site.code, codeBSS: point.identifiers?.codeBSS, identifiers: point.identifiers ?? {}}
}

async function locatePoint(tx, {point, existing, owned, waterBodyType}) {
  const coords = await coordinatesOf(tx, existing)
  const hasCoordinates = Number.isFinite(point.longitude) && Number.isFinite(point.latitude)
  const distance = coords && hasCoordinates ? distanceMetres(coords, point) : null
  if (distance > 1000) return {...blocked('POINT_COORDINATE_CONFLICT', [existing.id]), distanceMetres: Math.round(distance)}
  const writeCoords = hasCoordinates && (!coords || (owned && distance > 0.1))
  const xy = writeCoords ? [point.longitude, point.latitude] : coords ? [coords.lon, coords.lat] : null
  try {
    const zoneIds = xy ? await getZoneIdsForCoordinates({type: 'Point', coordinates: xy}, {waterBodyType, client: tx}) : []
    return {writeCoords, zoneIds}
  } catch (error) {
    if (error.status !== 409) throw error
    return blocked(error.data?.code ?? 'AMBIGUOUS_ZONES')
  }
}

async function savePoint(tx, {existing, data, changes, point, pointId, writeCoords, ref, key}) {
  if (!existing) await tx.pointPrelevement.create({data})
  else if (Object.keys(changes).length) await tx.pointPrelevement.update({where: {id: pointId}, data: changes})
  if (writeCoords) await tx.$executeRaw`UPDATE "PointPrelevement" SET coordinates=ST_SetSRID(ST_MakePoint(${point.longitude},${point.latitude}),4326), "updatedAt"=now() WHERE id=${pointId}::uuid`
  if (writeCoords || changes.waterBodyType) await refreshPointPrelevementZones(tx, pointId)
  if (!ref) await tx.externalReference.create({data: {...key, pointPrelevementId: pointId, metadata: {name: point.name}}})
}

export async function resolvePoint(tx, input) {
  const {site, point, apply} = input
  const name = `${site.code} - ${point.name}`
  const key = refKey('POINT', `${site.code}:${point.flowType}:${point.name.normalize('NFKC').trim().toLowerCase()}`)
  const info = {code: site.code, name, flowType: point.flowType, pointId: null}
  if (!point.flowType) return {...info, ...blocked('UNKNOWN_POINT_FLOW_OR_WATER_BODY')}
  const result = await findPoint(tx, {...input, key, name})
  if (result.action === 'blocked') return {...info, ...result}
  const {existing, ref} = result
  if (!(point.waterBodyType || existing?.waterBodyType) && point.nature !== 'AEP') return {...info, ...blocked('UNKNOWN_POINT_FLOW_OR_WATER_BODY')}
  const pointId = existing?.id ?? importId('point', key.externalId)
  const owned = existing?.sourceId === `${provider}:${key.externalId}`
  const changes = existing ? pointUpdates(point, existing, site, name, owned) : {}
  const data = existing ? changes : creationData(point, {pointId, name, key, site})
  const location = await locatePoint(tx, {point, existing, owned, waterBodyType: data.waterBodyType ?? existing?.waterBodyType})
  if (location.action === 'blocked') return {...info, pointId, ...location}
  const action = !existing ? 'created' : Object.keys(changes).length || location.writeCoords ? 'updated' : ref ? 'unchanged' : 'matched'
  if (apply) await savePoint(tx, {existing, data, changes, point, pointId, ...location, ref, key})
  return {...info, pointId, action, zoneIds: location.zoneIds, changes}
}

export async function resolveExploitation(tx, {declarantId, pointId, zoneIds, year, apply}) {
  const where = {declarantUserId: declarantId, pointPrelevementId: pointId}
  const rows = await tx.declarantPointPrelevement.findMany({where, select: {id: true, status: true, startDate: true, endDate: true, usageId: true, sourceId: true}})
  const operational = rows.filter(e => ['EN_ACTIVITE', 'NON_RENSEIGNE'].includes(e.status)
    && (!e.startDate || e.startDate.getUTCFullYear() <= year) && (!e.endDate || e.endDate.getUTCFullYear() >= year))
  if (operational.length > 1 || (rows.length && !operational.length)) return blocked('EXPLOITATION_AMBIGUOUS_OR_INACTIVE', rows.map(e => e.id))
  const sourceId = `${provider}:${declarantId}:${pointId}`
  const existing = operational[0]
  const exploitationId = existing?.id ?? importId('exploitation', sourceId)
  const usageId = existing?.usageId ?? (await tx.sandreWaterUse.findUniqueOrThrow({where: {code: '4'}, select: {id: true}})).id
  if (apply && !existing) {
    const data = {...where, id: exploitationId, sourceId, status: 'EN_ACTIVITE', usageId}
    await assertExploitationMultiplicity(tx, data)
    await tx.declarantPointPrelevement.create({data})
    if (zoneIds.length) await tx.declarantZone.createMany({data: zoneIds.map(zoneId => ({zoneId, declarantUserId: declarantId, source: 'EXPLOITATION'})), skipDuplicates: true})
  }
  return {exploitationId, usageId, startDate: existing?.startDate, endDate: existing?.endDate, action: !existing ? 'created' : existing.sourceId === sourceId ? 'unchanged' : 'matched'}
}
