import {Buffer} from 'node:buffer'
import {createHash} from 'node:crypto'
import createHttpError from 'http-errors'
import {addAuditMetadata} from '../audit/context.js'
import {NATIVE_DECLARATION_TYPES} from '../constants/native-declaration-types.js'
import {MAX_SIGNATURE_AGE_MS, scanRequestFiles} from './antivirus.js'
import {validateDeclarationFile} from './orchestration-client.js'

// Keep only the server's successful checks between preview and submission.
// Eviction, a restart or another API replica simply means checking again.
const TTL_MS = 5 * 60_000
const MAX_ENTRIES = 256
const MAX_ENTRY_BYTES = 32 * 1024
const previews = new Map()

setInterval(() => {
  const now = Date.now()
  for (const [key, entry] of previews) {
    if (entry.expiresAt <= now) previews.delete(key)
  }
}, 60_000).unref()

function identifyFile(req, {type, declarantUserId, allowedDeclarationType}, file) {
  if (!req.authToken || !NATIVE_DECLARATION_TYPES.has(type)) return null
  const sha256 = createHash('sha256').update(file.buffer).digest('hex')
  const key = createHash('sha256').update(JSON.stringify([
    req.authToken, req.user.id, req.auth?.actor?.id, declarantUserId,
    type, allowedDeclarationType.id, allowedDeclarationType.version,
    file.originalname, file.mimetype, sha256
  ])).digest('hex')
  return {key, sha256}
}

function consume(identity, now) {
  if (!identity) return
  const entry = previews.get(identity.key)
  previews.delete(identity.key)
  if (entry && entry.expiresAt > now) return JSON.parse(entry.payload)
}

function remember(identity, antivirus, report, startedAt) {
  if (!identity || antivirus?.sha256 !== identity.sha256 || !report?.version
    || !report.errors.every(issue => issue.severity === 'warning')) return

  const expiresAt = Math.min(startedAt + TTL_MS, Date.parse(antivirus.signatureUpdatedAt) + MAX_SIGNATURE_AGE_MS)
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return
  const payload = JSON.stringify({antivirus, report})
  if (Buffer.byteLength(payload) > MAX_ENTRY_BYTES) return
  previews.set(identity.key, {expiresAt, payload})
  if (previews.size > MAX_ENTRIES) previews.delete(previews.keys().next().value)
}

// The caller checks rights and file types on both endpoints. No verdict,
// fingerprint or validation report from the request body is trusted here.
export async function checkDeclarationFiles(req, res, context, {
  scanFiles = scanRequestFiles, validateFile = validateDeclarationFile
} = {}) {
  const {files, type, preview} = context
  const startedAt = Date.now()
  const identities = files.map(file => identifyFile(req, context, file))
  const checked = identities.map(identity => {
    // A new preview invalidates the previous one, even if the new scan fails.
    const previous = consume(identity, startedAt)
    return preview ? undefined : previous
  })
  const fresh = files.filter((_, i) => !checked[i])
  const scan = fresh.length ? await scanFiles(req, res, fresh) : null
  let next = 0
  for (const [i, file] of files.entries()) {
    if (checked[i]) continue
    const antivirus = scan?.files?.[next++]
    try {
      // Avoid parsing fifty spreadsheets concurrently on the orchestration service.
      // eslint-disable-next-line no-await-in-loop
      const report = await validateFile({type, buffer: file.buffer})
      checked[i] = {antivirus, report}
      if (preview) remember(identities[i], antivirus, report, startedAt)
    } catch {
      throw createHttpError(503, 'La vérification du fichier est indisponible. Réessayez dans quelques instants.')
    }
  }
  if (fresh.length < files.length) {
    addAuditMetadata(req, {antivirus: {files: checked.map(item => item.antivirus), reused: files.length - fresh.length}})
  }
  return checked.map(item => item.report)
}
