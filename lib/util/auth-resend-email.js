import process from 'node:process'
import parseAddresses from 'nodemailer/lib/addressparser'
import {normalizeEmail, prefixEmailSubject, sendEmail, validateEmailConfig} from './email.js'

function resendConfig() {
  const {PE_DEPLOY_ENV: environment, AUTH_RESEND_TRANSPORT, BREVO_API_KEY, SMTP_FROM} = process.env
  const defaultTransport = {prod: 'brevo', testing: 'smtp', demo: 'smtp'}[environment]
  const transport = AUTH_RESEND_TRANSPORT ?? defaultTransport
  try {
    if (transport === 'smtp') {
      validateEmailConfig()
      return {transport}
    }

    // A Brevo key may already be configured for unrelated notifications in testing.
    if (transport !== 'brevo' || environment !== 'prod' || !BREVO_API_KEY?.trim() || !SMTP_FROM || /[\r\n]/u.test(SMTP_FROM)) return null
    const addresses = parseAddresses(SMTP_FROM)
    if (addresses.length !== 1) return null
    const {address, name} = addresses[0]
    return {transport, sender: {email: normalizeEmail(address), ...(name && {name})}}
  } catch {
    return null
  }
}

export function isAuthResendEnabled() {
  return Boolean(resendConfig())
}

export async function sendAuthResendEmail(to, subject, html) {
  const config = resendConfig()
  if (!config) throw new Error('Renvoi du lien de connexion indisponible.')

  try {
    if (config.transport === 'smtp') {
      await sendEmail(to, subject, html)
      return
    }

    const response = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      headers: {'api-key': process.env.BREVO_API_KEY, 'content-type': 'application/json', accept: 'application/json'},
      body: JSON.stringify({
        sender: config.sender,
        to: [{email: normalizeEmail(to)}],
        subject: prefixEmailSubject(subject),
        htmlContent: html
      })
    })
    // Never log a provider response or retry the one-time link via another transport.
    await response.body?.cancel()
    if (response.ok) return
  } catch {
    // Network exceptions can include headers, the recipient or the login URL.
  }

  throw new Error('Impossible de renvoyer le lien de connexion.')
}
