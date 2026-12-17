import crypto from 'node:crypto'
import process from 'node:process'
import {NATIVE_DECLARATION_TYPES} from '../constants/native-declaration-types.js'

export async function notifyDeclarationUploaded({declarationId, required = false}) {
  const baseUrl = process.env.ORCHESTRATION_BASE_URL
  const secret = process.env.ORCHESTRATION_WEBHOOK_SECRET

  if (!baseUrl) {
    if (required) {
      throw new Error('ORCHESTRATION_BASE_URL non défini')
    }

    console.warn('[orchestration] ORCHESTRATION_BASE_URL non défini, hook ignoré')
    return {queued: false, reason: 'ORCHESTRATION_BASE_URL_MISSING'}
  }

  if (!secret) {
    throw new Error('ORCHESTRATION_WEBHOOK_SECRET manquant')
  }

  const body = JSON.stringify({
    event: 'declaration.uploaded',
    declarationId
  })

  const signature = crypto
    .createHmac('sha256', secret)
    .update(body)
    .digest('hex')

  const response = await fetch(`${baseUrl}/hooks/declarations`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-PLE-Signature': signature
    },
    body
  })

  if (!response.ok) {
    const text = await response.text()
    throw new Error(`[orchestration] Hook failed ${response.status}: ${text}`)
  }

  let responseBody = null
  try {
    responseBody = await response.json()
  } catch {
    // A successful legacy hook may have no response body or job identifier.
  }

  return {
    queued: true,
    jobId: responseBody?.jobId ?? null
  }
}

// Validation does not enqueue a processing job or persist the submitted file.
// Authenticate both the format and the original bytes, without a base64 copy.
export async function validateDeclarationFile({type, buffer}, {env = process.env, send = fetch} = {}) {
  if (!NATIVE_DECLARATION_TYPES.has(type)) return null
  const {ORCHESTRATION_BASE_URL: baseUrl, ORCHESTRATION_WEBHOOK_SECRET: secret} = env
  if (!baseUrl || !secret) throw new Error('Validation des fichiers non configurée.')
  const signature = crypto.createHmac('sha256', secret).update(`${type}\n`).update(buffer).digest('hex')
  const response = await send(`${baseUrl}/hooks/declarations/validate?type=${type}`, {
    method: 'POST',
    headers: {'Content-Type': 'application/octet-stream', 'X-PLE-Signature': signature},
    redirect: 'error',
    signal: AbortSignal.timeout(180_000),
    body: buffer
  })
  if (!response.ok) throw new Error(`Validation indisponible (${response.status}).`)
  const report = await response.json()
  if (!report?.version || typeof report.version !== 'string' || !Array.isArray(report.errors)
    || !report.errors.every(issue => ['error', 'warning'].includes(issue?.severity)
      && typeof issue?.code === 'string' && typeof issue?.message === 'string')) {
    throw new Error('Rapport de validation invalide.')
  }
  if (report.compact === true && !report.errors.every(issue => Number.isSafeInteger(issue.count) && issue.count > 0)) {
    throw new Error('Nombre d’occurrences invalide.')
  }
  return {version: report.version, errors: report.errors, ...(report.compact === true && {compact: true})}
}
