import {parametersConfig} from '../parameters-config.js'
import createHttpError from 'http-errors'
import Joi from 'joi'

import {
  createDataExport,
  deleteDataExport,
  getDataExportDownloadUrl,
  getDataExportForUser,
  getDataExportGlossary,
  getDataExportOptions,
  searchExportOptions,
  listDataExports
} from '../services/data-exports.js'
import {getPermissionCodesForUserInZones} from '../services/zone-permissions.js'
import {getCurrentAgencyCampaignYear} from '../util/agency-campaign-year.js'
import {addJobProcessDataExport} from '../queues/jobs.js'

const exportIdSchema = Joi.string().guid({version: 'uuidv4'}).required()

const zonesSchema = Joi.array().items(Joi.string().guid({version: 'uuidv4'})).default([])
const agencyExportSchema = Joi.object({
  kind: Joi.string().valid('agence-eau').required(),
  year: Joi.number().integer().min(1001).required(),
  onlyWithAgencyPointId: Joi.boolean().strict(),
  zoneIds: zonesSchema
})

const createDataExportSchema = Joi.object({
  kind: Joi.string().valid('measures'),
  startDate: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).required(),
  endDate: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).required(),
  includeMeterReadings: Joi.boolean().default(false),
  pointIds: zonesSchema.unique(),
  preleveurIds: zonesSchema.unique(),
  metricTypeCodes: Joi.array().items(Joi.string().valid(...Object.keys(parametersConfig))).unique().default([]),
  usageIds: Joi.array().items(Joi.string().guid({version: 'uuidv4'})).default([]),
  zoneIds: zonesSchema,
  sandreZoneIds: Joi.array()
    .items(Joi.string().guid({version: 'uuidv4'}).lowercase())
    .unique()
    .default([]),
  waterBodyTypes: Joi.array()
    .items(Joi.string().valid('SUPERFICIELLE', 'SOUTERRAIN', 'TRANSITION'))
    .default([])
})

function getParisDateString(date = new Date()) {
  const parts = new Intl.DateTimeFormat('fr-FR', {
    day: '2-digit',
    month: '2-digit',
    timeZone: 'Europe/Paris',
    year: 'numeric'
  }).formatToParts(date)

  const values = Object.fromEntries(parts.map(part => [part.type, part.value]))

  return `${values.year}-${values.month}-${values.day}`
}

function validateExportId(rawExportId) {
  const {error, value} = exportIdSchema.validate(rawExportId)

  if (error) {
    throw createHttpError(400, 'Identifiant d’export invalide.')
  }

  return value
}

export function validateCreateDataExportPayload(body) {
  const agency = body?.kind === 'agence-eau'
  const schema = agency ? agencyExportSchema : createDataExportSchema
  const {error, value} = schema.required().validate(body, {
    abortEarly: false,
    stripUnknown: !agency
  })

  if (error) {
    throw createHttpError(400, error.details.map(detail => detail.message).join(' '))
  }

  if (agency) {
    if (value.year > getCurrentAgencyCampaignYear()) {
      throw createHttpError(400, 'La campagne sélectionnée n’a pas encore commencé.')
    }
    return value
  }

  if (value.startDate > value.endDate) {
    throw createHttpError(400, 'La date de début doit être antérieure ou égale à la date de fin.')
  }

  const today = getParisDateString()
  if (value.startDate > today || value.endDate > today) {
    throw createHttpError(400, 'La période exportée ne peut pas inclure de date future.')
  }

  return value
}

function asHttpError(error) {
  if (error.status) {
    return createHttpError(error.status, error.message)
  }

  return error
}

export async function getDataExportGlossaryHandler(req, res, next) {
  try {
    const permissions = await getPermissionCodesForUserInZones(req.user, req.permittedZoneIds)
    res.send(getDataExportGlossary(req.user, permissions))
  } catch (error) {
    next(asHttpError(error))
  }
}

export async function getDataExportOptionsHandler(req, res, next) {
  try {
    if (req.query?.filter !== undefined) {
      const {error, value} = Joi.object({
        filter: Joi.string().valid('points', 'preleveurs').required(),
        q: Joi.string().trim().allow('').max(120).default('')
      }).validate(req.query)
      if (error) throw createHttpError(400, 'Recherche de filtre invalide.')
      return res.send(await searchExportOptions(req.user, value))
    }
    const options = await getDataExportOptions(req.user)
    res.send(options)
  } catch (error) {
    next(asHttpError(error))
  }
}

export async function listDataExportsHandler(req, res, next) {
  try {
    const items = await listDataExports(req.user)
    res.send({items})
  } catch (error) {
    next(asHttpError(error))
  }
}

export async function createDataExportHandler(req, res, next) {
  try {
    const filters = validateCreateDataExportPayload(req.body)
    const dataExport = await createDataExport({
      user: req.user,
      filters
    })

    await addJobProcessDataExport(dataExport.id)

    res.status(202).send(dataExport)
  } catch (error) {
    next(asHttpError(error))
  }
}

export async function getDataExportHandler(req, res, next) {
  try {
    const exportId = validateExportId(req.params.exportId)
    const dataExport = await getDataExportForUser(req.user, exportId)

    if (!dataExport) {
      throw createHttpError(404, 'Export introuvable.')
    }

    res.send(dataExport)
  } catch (error) {
    next(asHttpError(error))
  }
}

export async function getDataExportDownloadHandler(req, res, next) {
  try {
    const exportId = validateExportId(req.params.exportId)
    const dataExport = await getDataExportDownloadUrl(req.user, exportId)

    if (!dataExport) {
      throw createHttpError(404, 'Export introuvable.')
    }

    res.send(dataExport)
  } catch (error) {
    next(asHttpError(error))
  }
}

export async function deleteDataExportHandler(req, res, next) {
  try {
    const exportId = validateExportId(req.params.exportId)
    const dataExport = await deleteDataExport(req.user, exportId)

    if (!dataExport) {
      throw createHttpError(404, 'Export introuvable.')
    }

    res.status(204).send()
  } catch (error) {
    next(asHttpError(error))
  }
}
