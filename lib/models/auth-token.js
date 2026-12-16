import {randomUUID} from 'node:crypto'
import process from 'node:process'
import {prisma} from '../../db/prisma.js'
import {lockActiveUser} from './user.js'
import {resolveMagicLinkUser} from './preleveur-login.js'

export const AUTH_TOKEN_TTL = Number.parseInt(
  process.env.AUTH_TOKEN_TTL || '900',
  10
)

/**
 * Crée un AuthToken pour un utilisateur EXISTANT.
 */
export async function createAuthTokenForUser(userId, ttl = AUTH_TOKEN_TTL, {
  authVersion,
  loginEmail = null,
  client = prisma
} = {}) {
  if (!Number.isInteger(authVersion) || authVersion < 0) {
    throw new Error('Une génération d’authentification valide est requise.')
  }

  const token = randomUUID()
  const now = new Date()
  const expiresAt = new Date(now.getTime() + (ttl * 1000))

  const authToken = await client.authToken.create({
    data: {
      token,
      userId,
      authVersion,
      loginEmail,
      expiresAt
    }
  })

  return {
    id: authToken.id,
    token: authToken.token,
    userId: authToken.userId,
    createdAt: authToken.createdAt,
    expiresAt: authToken.expiresAt
  }
}

// The ticket only references a token. Resolve the original address again in
// case an alias, profile or permission changed during the countdown.
export async function getResendableAuthToken({email, authTokenId}, {
  client = prisma,
  findUserByEmail = resolveMagicLinkUser,
  lockUser = lockActiveUser
} = {}) {
  if (!authTokenId) return null

  return client.$transaction(async transaction => {
    const options = {client: transaction}
    const candidate = await findUserByEmail(email, options)
    if (!candidate || !await lockUser(candidate.id, options)) return null

    const user = await findUserByEmail(email, options)
    if (!user || user.id !== candidate.id) return null
    const authToken = await transaction.authToken.findFirst({
      where: {
        id: authTokenId,
        userId: user.id,
        authVersion: user.authVersion,
        loginEmail: user.loginEmail ?? null,
        expiresAt: {gt: new Date()}
      }
    })
    return authToken ? {user, authToken} : null
  })
}

export async function issueAuthTokenForLoginEmail(email, ttl = AUTH_TOKEN_TTL, {
  client = prisma,
  findUserByEmail = resolveMagicLinkUser,
  lockUser = lockActiveUser
} = {}) {
  const candidate = await findUserByEmail(email, {client})
  if (!candidate) {
    return null
  }

  return client.$transaction(async transaction => {
    if (!await lockUser(candidate.id, {client: transaction})) {
      return null
    }

    const currentUser = await findUserByEmail(email, {client: transaction})
    if (!currentUser || currentUser.id !== candidate.id) {
      return null
    }

    const authToken = await createAuthTokenForUser(currentUser.id, ttl, {
      authVersion: currentUser.authVersion,
      loginEmail: currentUser.loginEmail ?? null,
      client: transaction
    })

    return {authToken, user: currentUser}
  })
}

/**
 * Crée un AuthToken pour un utilisateur EXISTANT identifié par email.
 */
export async function createAuthToken(email, ttl = AUTH_TOKEN_TTL) {
  const issued = await issueAuthTokenForLoginEmail(email, ttl)

  if (!issued) {
    throw new Error('USER_NOT_FOUND')
  }

  return issued.authToken
}

/**
 * Récupère un AuthToken valide (non expiré)
 */
export async function getAuthTokenByToken(token, {
  client = prisma,
  now = new Date()
} = {}) {
  const authToken = await client.authToken.findFirst({
    where: {
      token,
      expiresAt: {
        gt: now
      }
    }
  })

  return authToken ?? null
}

/**
 * Supprime un AuthToken par son token
 */
export async function deleteAuthToken(token) {
  await prisma.authToken.delete({
    where: {token}
  })
}
