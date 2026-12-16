import {createHash, randomUUID} from 'node:crypto'
import process from 'node:process'
import test from 'ava'
import IORedis from 'ioredis'
import {claimResendTicket, createResendTicket} from '../auth-resend-store.js'

const integration = process.env.QUEUE_INTEGRATION_TESTS === '1' ? test.serial : test.skip

function disposableRedis(t) {
  const url = new URL(process.env.REDIS_URL ?? '')
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && url.port === '56391'
  const ci = process.env.CI === 'true' && ['127.0.0.1', 'localhost', 'redis'].includes(url.hostname)
    && ['', '6379'].includes(url.port)
  if (process.env.NODE_ENV !== 'test' || url.protocol !== 'redis:' || url.pathname !== '/0'
    || url.search || url.hash || (!local && !ci)) {
    throw new Error('Ces tests exigent le Redis jetable dédié, base 0.')
  }

  const redis = new IORedis({host: url.hostname, port: Number(url.port || 6379), db: 0, protocol: 2})
  t.teardown(() => redis.disconnect())
  return redis
}

function fixture() {
  return {email: `alias+${randomUUID()}@example.test`, authTokenId: randomUUID(),
    expiresAt: new Date(Date.now() + 900_000), prefixUrl: 'http://localhost:3000'}
}

function ticketKey({id}) {
  return `auth:{resend}:v1:ticket:${createHash('sha256').update(id).digest('hex')}`
}

integration('l’identifiant de renvoi conserve le destinataire, le délai serveur et l’expiration initiale', async t => {
  const redis = disposableRedis(t)
  const {email, authTokenId, prefixUrl, expiresAt} = fixture()
  const grant = await createResendTicket({email, authTokenId, prefixUrl, expiresAt, token: randomUUID()}, {redis})
  t.not(grant.id, authTokenId)
  t.is(grant.waitSeconds, 60)
  t.true(grant.expiresInSeconds > 60 && grant.expiresInSeconds <= 900)
  const key = ticketKey(grant)
  const stored = await redis.hgetall(key)
  t.deepEqual(JSON.parse(stored.ticket), {email, authTokenId, prefixUrl})
  t.false(stored.recipient.includes(email))
  const now = await redis.time()
  const remaining = Number(stored.readyAt) - (Number(now[0]) * 1000 + Math.floor(Number(now[1]) / 1000))
  t.true(remaining > 58_000 && remaining <= 60_000)
  const early = await claimResendTicket(grant.id, {redis})
  t.true(early.retryAfterSeconds > 0 && early.retryAfterSeconds <= 60)
  t.is(await redis.pexpiretime(key), expiresAt.getTime())

  // Advance only this fixture's eligibility, keeping the real Redis expiry.
  await redis.hset(key, 'readyAt', 0)
  const claims = await Promise.all(Array.from({length: 10}, () => claimResendTicket(grant.id, {redis})))
  t.deepEqual(claims.filter(Boolean), [{ticket: {email, authTokenId, prefixUrl}}])
  t.is(await claimResendTicket(grant.id, {redis}), null)
})

integration('deux demandes concurrentes pour la même adresse normalisée partagent le quota de 60 secondes', async t => {
  const redis = disposableRedis(t)
  const first = fixture()
  const second = {...fixture(), email: ` ${first.email.toUpperCase()} `}
  const grants = await Promise.all([first, second].map(data => createResendTicket(data, {redis})))
  const recipientKey = await redis.hget(ticketKey(grants[0]), 'recipient')
  await Promise.all(grants.map(grant => redis.hset(ticketKey(grant), 'readyAt', 0)))
  const claims = await Promise.all(grants.map(grant => claimResendTicket(grant.id, {redis})))
  t.is(claims.filter(Boolean).length, 1)
  t.is(claims.find(Boolean).ticket.email, first.email)
  const ttl = await redis.pttl(recipientKey)
  t.true(ttl > 58_000 && ttl <= 60_000)
  await redis.del(recipientKey)
  t.deepEqual(await Promise.all(grants.map(grant => claimResendTicket(grant.id, {redis}))), [null, null])
  const next = await createResendTicket(first, {redis})
  await redis.hset(ticketKey(next), 'readyAt', 0)
  t.is((await claimResendTicket(next.id, {redis})).ticket.authTokenId, first.authTokenId)
})

integration('les adresses inconnues suivent le même délai, sans jeton de connexion', async t => {
  const redis = disposableRedis(t)
  const {email, expiresAt} = fixture()
  const grant = await createResendTicket({email, expiresAt, authTokenId: null}, {redis})
  t.is(grant.waitSeconds, 60)
  t.true((await claimResendTicket(grant.id, {redis})).retryAfterSeconds > 0)
  await redis.hset(ticketKey(grant), 'readyAt', 0)
  t.deepEqual(await claimResendTicket(grant.id, {redis}), {ticket: {email, authTokenId: null, prefixUrl: null}})
})

integration('un lien expiré ou sans délai de renvoi suffisant ne permet aucun renvoi', async t => {
  const redis = disposableRedis(t)
  const data = fixture()
  t.is(await createResendTicket({...data, expiresAt: new Date(Date.now() - 1000)}, {redis}), null)
  t.is(await createResendTicket({...data, expiresAt: new Date(Date.now() + 30_000)}, {redis}), null)
  t.is(await claimResendTicket(randomUUID(), {redis}), null)
  const grant = await createResendTicket(data, {redis})
  await redis.pexpire(ticketKey(grant), 0)
  t.is(await claimResendTicket(grant.id, {redis}), null)
})

integration('Redis indisponible laisse le premier envoi intact et ferme le renvoi', async t => {
  const redis = disposableRedis(t)
  await redis.ping()
  redis.disconnect()
  t.is(await createResendTicket(fixture(), {redis}), null)
  await t.throwsAsync(claimResendTicket(randomUUID(), {redis}), {message: 'Service de renvoi temporairement indisponible.'})
})
