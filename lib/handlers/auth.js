import process from 'node:process'
import createHttpError from 'http-errors'
import {prisma} from '../../db/prisma.js'
import {getUserById, lockActiveUser, updateLastLoginAt} from '../models/user.js'
import {AUTH_TOKEN_TTL, getAuthTokenByToken, issueAuthTokenForLoginEmail, getResendableAuthToken} from '../models/auth-token.js'
import {createResendTicket, claimResendTicket} from '../services/auth-resend-store.js'
import {isAuthResendEnabled, sendAuthResendEmail} from '../util/auth-resend-email.js'
import {createSessionToken, deleteSessionToken} from '../models/session-token.js'
import {normalizeEmail, sendEmail} from '../util/email.js'
import {renderMagicLinkEmail} from '../util/email-templates.js'
import {isPreleveurEmailIdentity, preleveurSessionOptions} from '../models/preleveur-login.js'
import {
  addUnknownLoginAuditMetadata, addAuditMetadata,
  setAuditSubject
} from '../audit/context.js'

const FRONT_URL = process.env.FRONT_URL || 'http://localhost:3000'
const SUBJECT = 'Connexion à Partageons l\'eau'
const ACCEPTED = {success: true, message: 'Demande prise en compte.'}
const TICKET_ID = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i

async function deliverLoginLink(address, issued, send) {
  const {authToken, user} = issued
  const html = await renderMagicLinkEmail(user, authToken.token, address.prefixUrl || FRONT_URL, authToken)
  await send(address.email, SUBJECT, html)
}

function loginAddress({email, prefixUrl} = {}) {
  if (!email) {
    throw createHttpError(400, 'L\'email est requis')
  }

  // Valider prefixUrl s'il est fourni
  if (prefixUrl) {
    let parsed
    try { parsed = new URL(prefixUrl) } catch { throw createHttpError(400, 'Adresse locale invalide.') }
    if (parsed.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(parsed.hostname) || !parsed.port
      || parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') {
      throw createHttpError(400, 'Le prefixUrl doit être une adresse HTTP locale avec un port.')
    }
  }

  return {email: normalizeEmail(email), prefixUrl: prefixUrl || null}
}

export async function requestAuth(req, res) {
  return handleLoginRequest(req, res)
}

export async function handleLoginRequest(req, res, {
  issue = issueAuthTokenForLoginEmail, send = sendEmail, enabled = isAuthResendEnabled, createTicket = createResendTicket
} = {}) {
  const address = loginAddress(req.body)
  const issued = await issue(address.email)
  // Give unknown addresses the same countdown, without issuing a login token.
  const resend = enabled() && await createTicket({
    ...address,
    authTokenId: issued?.authToken.id ?? null,
    expiresAt: issued?.authToken.expiresAt ?? new Date(Date.now() + AUTH_TOKEN_TTL * 1000)
  })
  if (issued) {
    setAuditSubject(req, issued.user)
    try {
      await deliverLoginLink(address, issued, send)
    } catch (error) {
      // Keep the manual alternative available even after a synchronous SMTP refusal.
      if (!resend) throw error
      addAuditMetadata(req, {initialDeliveryFailed: true})
    }
  } else {
    addUnknownLoginAuditMetadata(req, address.email)
  }

  return res.status(200).send(resend ? {...ACCEPTED, resend} : ACCEPTED)
}

export async function resendAuth(req, res) {
  return handleLoginResend(req, res)
}

export async function handleLoginResend(req, res, {
  claim = claimResendTicket, resolve = getResendableAuthToken, send = sendAuthResendEmail, enabled = isAuthResendEnabled
} = {}) {
  const id = req.body?.id
  if (typeof id !== 'string' || !TICKET_ID.test(id) || Object.keys(req.body).length !== 1) {
    throw createHttpError(400, 'Demande de renvoi invalide.')
  }
  const unavailable = () => res.status(503).send({success: false, message: 'Renvoi indisponible. Veuillez demander un nouveau lien.'})
  if (!enabled()) return unavailable()
  let reservation
  try {
    reservation = await claim(id)
  } catch {
    return unavailable()
  }
  if (reservation?.retryAfterSeconds) {
    const {retryAfterSeconds} = reservation
    res.set('Retry-After', String(retryAfterSeconds))
    return res.status(429).send({success: false, retryAfterSeconds, message: 'Veuillez patienter avant de renvoyer le mail.'})
  }

  const ticket = reservation?.ticket
  if (!ticket) return res.status(200).send(ACCEPTED)
  const issued = await resolve(ticket)
  if (issued) {
    setAuditSubject(req, issued.user)
    try {
      await deliverLoginLink(ticket, issued, send)
    } catch {
      // A timeout may follow acceptance. Do not retry or disclose account existence.
      addAuditMetadata(req, {resendDeliveryFailed: true})
      console.error('[auth] Échec du renvoi du lien de connexion.')
    }
  } else {
    addUnknownLoginAuditMetadata(req, ticket.email)
  }
  return res.status(200).send(ACCEPTED)
}

export async function processAuthTokenVerification(token, req, {
  client = prisma,
  getAuthTokenByToken: findAuthTokenByToken = getAuthTokenByToken,
  getUserById: findUserById = getUserById,
  lockUser = lockActiveUser,
  createSessionToken: createUserSession = createSessionToken,
  getProfileSessionOptions = preleveurSessionOptions,
  updateLastLoginAt: updateUserLastLoginAt = updateLastLoginAt
} = {}) {
  if (!token) {
    throw createHttpError(400, 'Le token est requis')
  }

  // Vérifier le token d'authentification
  const authToken = await findAuthTokenByToken(token, {client})

  if (!authToken) {
    throw createHttpError(401, 'Token invalide ou expiré')
  }

  const authenticated = await client.$transaction(async transaction => {
    if (!await lockUser(authToken.userId, {client: transaction})) {
      return null
    }

    const currentAuthToken = await findAuthTokenByToken(token, {
      client: transaction
    })
    if (!currentAuthToken || currentAuthToken.userId !== authToken.userId) {
      return null
    }

    const user = await findUserById(authToken.userId, {client: transaction})
    if (!user || user.deletedAt || !Number.isInteger(currentAuthToken.authVersion)
      || currentAuthToken.authVersion !== user.authVersion) {
      return null
    }
    if (currentAuthToken.loginEmail && !isPreleveurEmailIdentity(user, currentAuthToken.loginEmail)) return null
    const profileOptions = currentAuthToken.loginEmail
      ? await getProfileSessionOptions(user, currentAuthToken.loginEmail, {client: transaction}) : {}
    if (currentAuthToken.loginEmail && !profileOptions.loginEmail) return null

    const session = await createUserSession(user.id, user.role, undefined, {
      authVersion: user.authVersion,
      ...profileOptions,
      client: transaction
    })
    await updateUserLastLoginAt(user.id, {client: transaction})

    return {session, user}
  })

  if (!authenticated) {
    throw createHttpError(401, 'Utilisateur non trouvé')
  }

  setAuditSubject(req, authenticated.user)

  return authenticated.session
}

export async function verifyAuthToken(req, res) {
  const {token} = req.body

  const session = await processAuthTokenVerification(token, req)

  res.status(200).send({
    success: true,
    token: session.token,
    expiresAt: session.expiresAt,
    ...(session.profileSelectionRequired !== undefined ? {profileSelectionRequired: session.profileSelectionRequired} : {})
  })
}

export async function logout(req, res) {
  const authHeader = req.get('Authorization')

  if (!authHeader) {
    throw createHttpError(401, 'Non authentifié')
  }

  const parts = authHeader.split(' ')
  if (parts.length !== 2 || parts[0] !== 'Bearer') {
    throw createHttpError(401, 'Format d\'authentification invalide')
  }

  const token = parts[1]

  await deleteSessionToken(token)

  res.status(200).send({
    success: true,
    message: 'Déconnexion réussie'
  })
}
