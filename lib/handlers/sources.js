import createHttpError from 'http-errors'
import {prisma} from '../../db/prisma.js'
import {loadVerificationDetail, VERIFICATION_STATUSES} from '../services/declaration-verification.js'
import {
  getSourceForAdmin,
  getSourceForInstructor,
  listSourcesForAdmin,
  listSourcesForInstructor
} from '../services/instructor-sources.js'
import {
  getPermissionZoneIdsForUser,
  hasZonePermission
} from '../services/zone-permissions.js'

const ALLOWED_SOURCE_STATUSES = [
  'WITHDRAWN',
  'TO_INSTRUCT',
  'VALIDATED',
  'REJECTED',
  'PARTIALLY_VALIDATED',
  'INSTRUCTION_IN_PROGRESS'
]
const ALLOWED_SOURCE_TYPES = [
  'MANUAL',
  'SPREADSHEET',
  'API'
]
const EMPTY_SOURCE_TYPES_FILTER = 'NONE'
const DEFAULT_PAGE = 1
const DEFAULT_PAGE_SIZE = 25
const MAX_PAGE_SIZE = 100

function parseStatuses(rawStatuses, allowed = ALLOWED_SOURCE_STATUSES) {
  if (!rawStatuses) {
    return undefined
  }

  const values = Array.isArray(rawStatuses) ? rawStatuses : [rawStatuses]

  const statuses = values
    .flatMap(value => String(value).split(','))
    .map(value => value.trim())
    .filter(Boolean)

  if (statuses.length === 0) {
    return undefined
  }

  const invalidStatuses = statuses.filter(status => !allowed.includes(status))

  if (invalidStatuses.length > 0) {
    throw createHttpError(
      400,
      `Statut(s) invalide(s) : ${invalidStatuses.join(', ')}. Valeurs autorisées : ${allowed.join(', ')}.`
    )
  }

  return [...new Set(statuses)]
}

function parseTypes(rawTypes) {
  if (!rawTypes) {
    return undefined
  }

  const values = Array.isArray(rawTypes) ? rawTypes : [rawTypes]

  const types = values
    .flatMap(value => String(value).split(','))
    .map(value => value.trim())
    .filter(Boolean)

  if (types.length === 0) {
    return undefined
  }

  if (types.includes(EMPTY_SOURCE_TYPES_FILTER)) {
    return []
  }

  const invalidTypes = types.filter(type => !ALLOWED_SOURCE_TYPES.includes(type))

  if (invalidTypes.length > 0) {
    throw createHttpError(
      400,
      `Type(s) invalide(s) : ${invalidTypes.join(', ')}. Valeurs autorisées : ${ALLOWED_SOURCE_TYPES.join(', ')}.`
    )
  }

  return [...new Set(types)]
}

function parsePositiveInteger(value, {defaultValue, max} = {}) {
  if (value === undefined) {
    return defaultValue
  }

  const number = Number.parseInt(String(value), 10)

  if (!Number.isInteger(number) || number < 1) {
    throw createHttpError(400, 'Paramètre de pagination invalide.')
  }

  return max ? Math.min(number, max) : number
}

function parseBoolean(value, label) {
  if (value === undefined) {
    return undefined
  }

  const normalizedValue = String(value).trim().toLowerCase()

  if (['true', '1'].includes(normalizedValue)) {
    return true
  }

  if (['false', '0', ''].includes(normalizedValue)) {
    return undefined
  }

  throw createHttpError(400, `${label} doit être un booléen.`)
}

function parseDate(value, label) {
  if (!value) {
    return undefined
  }

  const text = String(value).trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    throw createHttpError(400, `${label} doit être au format YYYY-MM-DD.`)
  }

  const date = new Date(`${text}T00:00:00.000Z`)
  if (Number.isNaN(date.getTime())) {
    throw createHttpError(400, `${label} est invalide.`)
  }

  return date
}

export function parseSourceListQuery(query) {
  if (query.view !== undefined && query.view !== 'summary') {
    throw createHttpError(400, 'Le paramètre view doit valoir summary.')
  }
  const page = parsePositiveInteger(query.page, {defaultValue: DEFAULT_PAGE})
  const pageSize = parsePositiveInteger(query.pageSize ?? query.perPage, {
    defaultValue: DEFAULT_PAGE_SIZE,
    max: MAX_PAGE_SIZE
  })
  const startDate = parseDate(query.startDate, 'startDate')
  const endDate = parseDate(query.endDate, 'endDate')

  if (startDate && endDate && startDate > endDate) {
    throw createHttpError(400, 'startDate doit être antérieure ou égale à endDate.')
  }

  return {
    declarant: typeof query.declarant === 'string' ? query.declarant.trim() : undefined,
    dossierNumber: typeof query.dossierNumber === 'string' ? query.dossierNumber.trim() : undefined,
    endDate,
    page,
    pageSize,
    pointsToAssociate: parseBoolean(query.pointsToAssociate, 'pointsToAssociate'),
    startDate,
    statuses: parseStatuses(query.statuses),
    ...(query.verificationStatuses ? {verificationStatuses: parseStatuses(query.verificationStatuses, VERIFICATION_STATUSES)} : {}),
    types: parseTypes(query.types),
    ...(query.view === 'summary' ? {view: 'summary'} : {})
  }
}

export async function listMySourcesHandler(req, res, next) {
  try {
    const query = parseSourceListQuery(req.query)
    const data = req.user.role === 'ADMIN'
      ? await listSourcesForAdmin(query)
      : await listSourcesForInstructor({
        ...query,
        zoneIds: req.permittedZoneIds
      })

    return res.json({
      success: true,
      data
    })
  } catch (error) {
    return next(error)
  }
}

export async function getMySourceHandler(req, res, next) {
  try {
    const {sourceId} = req.params

    let item

    if (req.user.role === 'ADMIN') {
      item = await getSourceForAdmin(sourceId)
    } else {
      const [readZoneIds, instructZoneIds, reconcileZoneIds] = await Promise.all([
        getPermissionZoneIdsForUser(req.user, 'declaration.detail.read'),
        getPermissionZoneIdsForUser(req.user, 'declaration.instruct'),
        getPermissionZoneIdsForUser(req.user, 'declaration.reconcile')
      ])
      const canDownloadFiles = await hasZonePermission(
        req.user,
        'declaration.file.download',
        req.permittedZoneIds
      )

      item = await getSourceForInstructor(sourceId, {
        readZoneIds,
        instructZoneIds,
        reconcileZoneIds,
        canInstructUnmatched: await hasZonePermission(
          req.user,
          'declaration.instruct',
          req.permittedZoneIds
        ),
        canReconcileUnmatched: await hasZonePermission(
          req.user,
          'declaration.reconcile',
          req.permittedZoneIds
        ),
        canDownloadFiles
      })
    }

    if (!item) {
      return next(createHttpError(404, 'Source introuvable'))
    }

    if (item.declaration && !item.declaration.withdrawnAt && req.auth?.type === 'USER_SESSION') {
      const verification = await loadVerificationDetail(prisma, req.user, item.declaration.id)
      Object.assign(item.declaration, verification, {canVerify: verification.canVerify && !req.auth.impersonation})
    }

    return res.json({
      success: true,
      data: item
    })
  } catch (error) {
    return next(error)
  }
}
