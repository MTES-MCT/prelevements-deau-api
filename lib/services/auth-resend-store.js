import {createHash, randomUUID} from 'node:crypto'
import {getRedis} from '../queues/redis.js'
import {normalizeEmail} from '../util/email.js'

const WAIT_SECONDS = 60
const WAIT_MS = WAIT_SECONDS * 1000
const REDIS_TIMEOUT_MS = 1200

// Use the same clock for all replicas. Never extend the original expiry.
const CLOCK = `
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
`
const CREATE = `${CLOCK}
local lifetime = tonumber(ARGV[1]) - now
if lifetime <= tonumber(ARGV[2]) or redis.call('EXISTS', KEYS[1]) == 1 then return nil end
redis.call('HSET', KEYS[1], 'readyAt', now + tonumber(ARGV[2]), 'recipient', ARGV[3], 'ticket', ARGV[4])
redis.call('PEXPIREAT', KEYS[1], ARGV[1])
return math.ceil(lifetime / 1000)
`

// Claim before sending. Even a timeout from the provider must not cause a retry.
const CLAIM = `${CLOCK}
local data = redis.call('HMGET', KEYS[1], 'readyAt', 'recipient', 'ticket')
if not data[1] or data[2] ~= KEYS[2] or not data[3] then return nil end
local remaining = tonumber(data[1]) - now
if remaining > 0 then return math.ceil(remaining / 1000) end
redis.call('DEL', KEYS[1])
if not redis.call('SET', KEYS[2], '1', 'NX', 'PX', ARGV[1]) then return nil end
return data[3]
`

function key(kind, value) {
  return `auth:{resend}:v1:${kind}:${createHash('sha256').update(value).digest('hex')}`
}

async function withRedis(options, run) {
  let timer
  try {
    const redis = options.redis ?? getRedis()
    const timeout = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Timeout')), REDIS_TIMEOUT_MS)
    })
    return await Promise.race([run(redis), timeout])
  } catch {
    // Redis errors can include the command arguments.
    throw new Error('Service de renvoi temporairement indisponible.')
  } finally {
    clearTimeout(timer)
  }
}

export async function createResendTicket({email, authTokenId = null, expiresAt, prefixUrl = null}, options = {}) {
  const expiry = new Date(expiresAt).getTime()
  if (!Number.isFinite(expiry)) return null
  const recipient = normalizeEmail(email)
  const id = randomUUID()
  // Only store the database row identifier, never the authentication token.
  const ticket = JSON.stringify({email: recipient, authTokenId, prefixUrl})
  try {
    const expiresInSeconds = await withRedis(options, redis => redis.eval(
      CREATE, 1, key('ticket', id), expiry, WAIT_MS, key('recipient', recipient), ticket
    ))
    return expiresInSeconds ? {id, waitSeconds: WAIT_SECONDS, expiresInSeconds} : null
  } catch {
    // The initial SMTP delivery is independent from this optional feature.
    return null
  }
}

export async function claimResendTicket(id, options = {}) {
  if (typeof id !== 'string' || id.length !== 36) return null
  const ticketKey = key('ticket', id)
  return withRedis(options, async redis => {
    const recipientKey = await redis.hget(ticketKey, 'recipient')
    if (!recipientKey) return null
    const result = await redis.eval(CLAIM, 2, ticketKey, recipientKey, WAIT_MS)
    if (typeof result === 'number') return {retryAfterSeconds: result}
    return result ? {ticket: JSON.parse(result)} : null
  })
}
