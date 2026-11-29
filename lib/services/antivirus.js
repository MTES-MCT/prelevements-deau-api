import {Buffer} from 'node:buffer'
import {createHash} from 'node:crypto'
import https from 'node:https'
import process from 'node:process'
import createHttpError from 'http-errors'

export const MAX_FILE_BYTES = 50_000_000
const maxSignatureAge = 72 * 60 * 60 * 1000

function unavailable() {
  return createHttpError(503, 'L’analyse antivirus est temporairement indisponible. Réessayez dans quelques instants.', {code: 'ANTIVIRUS_UNAVAILABLE'})
}

export async function readFileBytes(stream, maxBytes = MAX_FILE_BYTES) {
  let length = 0
  const chunks = []
  for await (const chunk of stream) {
    length += chunk.length
    if (length > maxBytes) {
      throw createHttpError(413, 'Le fichier dépasse la taille maximale autorisée.')
    }

    chunks.push(chunk)
  }

  return Buffer.concat(chunks, length)
}

async function requestScan(buffer, {url, headers, timeoutMs}) {
  const response = await new Promise((resolve, reject) => {
    const request = https.request(url, {
      method: 'POST',
      agent: false,
      signal: AbortSignal.timeout(timeoutMs),
      headers
    }, resolve)
    request.once('error', reject)
    request.end(buffer)
  })

  if (response.statusCode !== 200 || !/^application\/json(?:;|$)/iv.test(response.headers['content-type'] ?? '')) {
    response.destroy()
    throw unavailable()
  }

  const body = await readFileBytes(response, 4096)
  return JSON.parse(body.toString('utf8'))
}

function scannerRequest(env, size) {
  const url = new URL(env.CLAMAV_URL)
  const token = env.CLAMAV_INVOKE_TOKEN
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash
    || !token || /\s/v.test(token)) {
    throw unavailable()
  }

  url.pathname = '/scan'
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/octet-stream',
    'Content-Length': size
  }
  if (env.CLAMAV_SCW_AUTH_TOKEN) {
    headers['X-Auth-Token'] = env.CLAMAV_SCW_AUTH_TOKEN
  }

  return {url, headers}
}

function validateScanMetadata(result, buffer) {
  const updatedAt = Date.parse(result?.signatureUpdatedAt)
  const age = Date.now() - updatedAt
  if (!Number.isFinite(age) || age < -60_000 || age > maxSignatureAge
    || typeof result.engineVersion !== 'string' || !result.engineVersion.trim()
    || typeof result.signatureVersion !== 'string' || !result.signatureVersion.trim()
    || result.bytes !== buffer.length || result.sha256 !== createHash('sha256').update(buffer).digest('hex')) {
    throw unavailable()
  }
}

export async function scanFile(buffer, {env = process.env, request = requestScan, timeoutMs = 180_000} = {}) {
  if (buffer.length > MAX_FILE_BYTES) {
    throw createHttpError(413, 'Le fichier dépasse la taille maximale autorisée.')
  }

  if (buffer.length === 0) {
    throw createHttpError(422, 'Le fichier est vide.')
  }

  let result
  try {
    result = await request(buffer, {...scannerRequest(env, buffer.length), timeoutMs})
  } catch {
    throw unavailable()
  }

  validateScanMetadata(result, buffer)

  switch (result.status) {
    case 'clean': {
      return
    }

    case 'infected': {
      throw createHttpError(422, 'L’antivirus a détecté une menace dans le fichier. Vérifiez-le avant de le renvoyer.')
    }

    case 'unscannable': {
      throw createHttpError(422, 'L’antivirus ne peut pas vérifier le fichier. Envoyez une version lisible et sans mot de passe.')
    }

    default: {
      throw unavailable()
    }
  }
}

// Le routeur Scalingo coupe les requêtes HTTP web à 30 s. Les workers disposent du délai complet.
export function scanInteractiveFile(buffer) {
  return scanFile(buffer, {timeoutMs: 15_000})
}
