import {randomUUID} from 'node:crypto'
import test from 'ava'
import {handleLoginRequest, handleLoginResend} from '../auth.js'

function response() {
  return {
    status(code) { this.code = code; return this },
    set(name, value) { this[name] = value },
    send(body) { this.body = body; return this }
  }
}

function recipient() {
  const email = 'alias@example.test'
  const user = {id: randomUUID(), email: 'account@example.test', authVersion: 1}
  const authToken = {id: randomUUID(), token: randomUUID(), expiresAt: new Date(Date.now() + 900_000)}
  return {email, issued: {authToken, user}, resend: {id: randomUUID(), waitSeconds: 60, expiresInSeconds: 900}}
}

test('la demande est neutre et le renvoi reprend la même adresse, le même lien et la même échéance', async t => {
  const {email, issued, resend} = recipient()
  const mails = []
  const tickets = []
  const prefixUrl = 'http://localhost:3000'
  const send = async (...args) => mails.push(args)
  const enabled = () => true
  const responses = await Promise.all([issued, null].map(async result => {
    const res = await handleLoginRequest({body: {email: email.toUpperCase(), prefixUrl}}, response(), {
      enabled, issue: async () => result, send,
      createTicket: async data => {
        tickets.push(data)
        return resend
      }
    })
    t.is(res.code, 200)
    return res.body
  }))

  t.deepEqual(responses[0], responses[1])
  t.deepEqual(responses[0], {success: true, message: 'Demande prise en compte.', resend})
  t.is(tickets[1].authTokenId, null)
  t.deepEqual(tickets[0], {email, authTokenId: issued.authToken.id, prefixUrl, expiresAt: issued.authToken.expiresAt})
  t.is(mails.length, 1)
  t.is(mails[0][0], email)
  t.true(mails[0][2].includes(`${prefixUrl}/auth/verify/${issued.authToken.token}`))
  t.true(mails[0][2].includes('heure de Paris'))
  await Promise.all(tickets.map(async ticket => {
    const res = await handleLoginResend({body: {id: resend.id}}, response(), {
      enabled, send, claim: async () => ({ticket}), resolve: async data => data.authTokenId ? issued : null
    })
    t.deepEqual(res.body, {success: true, message: 'Demande prise en compte.'})
  }))

  t.is(mails.length, 2)
  t.deepEqual(mails[0], mails[1])
})

test('le renvoi refuse tout changement de destinataire et respecte le délai serveur', async t => {
  const {email, resend} = recipient()
  const enabled = () => true
  const fail = async () => t.fail('aucun envoi autorisé')
  const call = (body, claim) => handleLoginResend({body}, response(), {claim, enabled, resolve: fail, send: fail})
  const invalid = [{id: resend.id, email}, {email}, {id: 'bad'}]
  await Promise.all(invalid.map(body => t.throwsAsync(call(body, fail), {message: 'Demande de renvoi invalide.'})))

  const early = await call({id: resend.id}, async () => ({retryAfterSeconds: 42}))
  t.is(early.code, 429)
  t.is(early['Retry-After'], '42')
  t.is(early.body.retryAfterSeconds, 42)
  const alreadyUsed = await call({id: resend.id}, async () => null)
  t.is(alreadyUsed.code, 200)
  const unavailable = await call({id: resend.id}, async () => { throw new Error('Redis') })
  t.is(unavailable.code, 503)
})

test('un échec SMTP laisse le renvoi disponible et la panne du stockage ne bloque pas la connexion initiale', async t => {
  const {email, issued, resend} = recipient()
  const options = {issue: async () => issued, enabled: () => true}
  const refused = await handleLoginRequest({body: {email}}, response(), {
    ...options, createTicket: async () => resend, send: async () => { throw new Error('SMTP') }
  })
  t.is(refused.body.resend, resend)
  let count = 0
  const degraded = await handleLoginRequest({body: {email}}, response(), {
    ...options, createTicket: async () => null, send: async () => { count += 1 }
  })
  t.is(count, 1)
  t.false('resend' in degraded.body)
})
