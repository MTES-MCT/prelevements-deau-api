import process from 'node:process'
import {mock} from 'node:test'
import test from 'ava'
import nodemailer from 'nodemailer'

// email.js reads SMTP settings at module initialization. Use only fake transports.
const from = 'Partageons l’eau <sender@example.test>'
Object.assign(process.env, {
  SMTP_HOST: 'localhost',
  SMTP_PORT: '1025',
  SMTP_USER: '',
  SMTP_PASSWORD: '',
  SMTP_FROM: from,
  MAIL_SUBJECT_PREFIX: '[TEST] '
})
const {sendAuthResendEmail, isAuthResendEnabled} = await import('../auth-resend-email.js')
const to = 'USER@example.test'
const subject = 'Connexion'
const html = '<a href="https://example.test/auth/verify/test-only">Connexion</a>'

test.beforeEach(t => {
  delete process.env.AUTH_RESEND_TRANSPORT
  Object.assign(process.env, {PE_DEPLOY_ENV: 'prod', SMTP_FROM: from, BREVO_API_KEY: 'mock-key'})
  t.context.http = mock.method(globalThis, 'fetch', async () => new Response('{}', {status: 201}))
  t.context.smtp = mock.fn()
  mock.method(nodemailer, 'createTransport', () => ({sendMail: t.context.smtp}))
})

test.afterEach.always(() => mock.restoreAll())

test.serial('en production, seul Brevo reçoit le lien initial et le sujet préfixé', async t => {
  t.true(isAuthResendEnabled())
  await sendAuthResendEmail(to, subject, html)
  t.is(t.context.http.mock.callCount(), 1)
  const [url, options] = t.context.http.mock.calls[0].arguments
  t.is(url, 'https://api.brevo.com/v3/smtp/email')
  t.is(options.method, 'POST')
  t.is(options.redirect, 'error')
  t.true(options.signal instanceof AbortSignal)
  t.is(options.headers['api-key'], 'mock-key')
  t.deepEqual(JSON.parse(options.body), {
    sender: {name: 'Partageons l’eau', email: 'sender@example.test'},
    to: [{email: 'user@example.test'}],
    subject: '[TEST] Connexion',
    htmlContent: html
  })
  t.is(t.context.smtp.mock.callCount(), 0)
})

test.serial('Brevo accepte aussi un expéditeur sans nom', async t => {
  process.env.SMTP_FROM = 'sender@example.test'
  await sendAuthResendEmail(to, subject, html)
  const [, options] = t.context.http.mock.calls[0].arguments
  t.deepEqual(JSON.parse(options.body).sender, {email: 'sender@example.test'})
})

for (const environment of ['testing', 'demo']) {
  test.serial(`${environment} utilise le relais SMTP et interdit Brevo même sur demande`, async t => {
    process.env.PE_DEPLOY_ENV = environment
    t.true(isAuthResendEnabled())
    await sendAuthResendEmail(to, subject, html)
    t.deepEqual(t.context.smtp.mock.calls[0].arguments, [{
      from, to: 'user@example.test', subject: '[TEST] Connexion', html
    }])
    process.env.AUTH_RESEND_TRANSPORT = 'brevo'
    t.false(isAuthResendEnabled())
    await t.throwsAsync(sendAuthResendEmail(to, subject, html))
    t.is(t.context.http.mock.callCount(), 0)
    t.is(t.context.smtp.mock.callCount(), 1)
  })
}

test.serial('hors déploiement, SMTP doit être demandé explicitement', async t => {
  delete process.env.PE_DEPLOY_ENV
  t.false(isAuthResendEnabled())
  process.env.AUTH_RESEND_TRANSPORT = 'smtp'
  await sendAuthResendEmail(to, subject, html)
  t.is(t.context.smtp.mock.callCount(), 1)
  t.is(t.context.http.mock.callCount(), 0)
})

test.serial('off, transport inconnu ou configuration Brevo invalide empêchent tout renvoi', async t => {
  process.env.AUTH_RESEND_TRANSPORT = 'off'
  t.false(isAuthResendEnabled())
  process.env.AUTH_RESEND_TRANSPORT = 'inconnu'
  t.false(isAuthResendEnabled())
  delete process.env.AUTH_RESEND_TRANSPORT
  for (const sender of ['', 'invalid', 'a@example.test, b@example.test', 'a@example.test\nCc: b@example.test']) {
    process.env.SMTP_FROM = sender
    t.false(isAuthResendEnabled())
  }

  process.env.SMTP_FROM = from
  delete process.env.BREVO_API_KEY
  t.false(isAuthResendEnabled())
  await t.throwsAsync(sendAuthResendEmail(to, subject, html))
  t.is(t.context.http.mock.callCount(), 0)
  t.is(t.context.smtp.mock.callCount(), 0)
})

test.serial('les refus et les erreurs réseau ne divulguent rien et ne déclenchent aucun autre envoi', async t => {
  const expected = {message: 'Impossible de renvoyer le lien de connexion.'}
  t.context.http.mock.mockImplementationOnce(async () => new Response(html, {status: 400}))
  await t.throwsAsync(sendAuthResendEmail(to, subject, html), expected)
  t.context.http.mock.mockImplementationOnce(async () => {
    throw new Error(`${to} ${html}`)
  })
  await t.throwsAsync(sendAuthResendEmail(to, subject, html), expected)
  t.is(t.context.http.mock.callCount(), 2)
  t.is(t.context.smtp.mock.callCount(), 0)
})
