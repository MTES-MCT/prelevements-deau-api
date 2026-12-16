import Joi from 'joi'
import createHttpError from 'http-errors'

const provider = Joi.string().valid('gidaf-pdo').required()
const zone = Joi.string().min(1).max(128).required()
const code = Joi.string().pattern(/^\d{10}$/u).required()
const name = Joi.string().trim().min(1).max(512)
const meter = Joi.string().trim().min(1).max(256)
const day = Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/u).custom((value, helpers) => {
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value ? value : helpers.error('any.invalid')
})
const measure = Joi.object({
  type: Joi.string().valid('index', 'volume').required(),
  start: day.required(), end: day.required(), value: Joi.number().min(0).required(),
  unit: Joi.string().valid('m3').required(), meter,
  dailyRatePeriod: Joi.object({start: day.required(), end: day.required()})
})
const point = Joi.object({
  name: name.required(), flowType: Joi.string().valid('PRELEVEMENT', 'REJET').allow(null).required(),
  nature: Joi.string().valid('NAPPE', 'AEP').allow(null).required(),
  waterBodyType: Joi.string().valid('SOUTERRAIN', 'SUPERFICIELLE', 'TRANSITION').allow(null).required(),
  longitude: Joi.number().min(-180).max(180).allow(null).required(), latitude: Joi.number().min(-90).max(90).allow(null).required(),
  identifiers: Joi.object({codeAIOT: code, codeBSS: Joi.string().pattern(/^BSS[0-9A-Z]{7}$/u), codeSANDREMasseDEau: name}).required(),
  measures: Joi.array().items(measure).max(50_000).required(), reliable: Joi.boolean().required(),
  // Detail rows are explanatory only. The API never reconciles them as measurements.
  detail: Joi.array().items(Joi.object().unknown(true)).max(50_000).required()
})
const workbook = Joi.object({
  code, siret: Joi.string().pattern(/^\d{14}$/u).allow(null).required(), name: name.required(),
  points: Joi.array().items(point).max(1000).required(),
  issues: Joi.array().items(Joi.object({
    code: Joi.string().max(100).required(), point: name.allow(''), row: Joi.number().integer().min(1)
  })).max(50_000).required()
})
const listSchema = Joi.object({provider, zone})
const ingestionSchema = Joi.object({
  provider, zone, year: Joi.number().integer().min(1000).max(9999).required(), dryRun: Joi.boolean().default(true),
  status: Joi.string().valid('ok', 'no-analysis', 'unknown-site').required(),
  workbook: Joi.when('status', {is: 'ok', then: workbook.required(), otherwise: Joi.forbidden()})
})

function validated(schema, input) {
  const {error, value} = schema.validate(input, {convert: false, errors: {render: false}})
  if (error) throw createHttpError(422, `Données d’import invalides (${error.details[0].path.join('.')}).`)
  return value
}

export const validateSiteQuery = query => validated(listSchema, query)

function validateDailyRatePeriod(row, flowType, year) {
  const {start, end} = row.dailyRatePeriod
  if (row.type !== 'volume' || flowType !== 'REJET' || row.start !== row.end || start > row.start || end < row.end
    || !start.startsWith(`${year}-`) || !end.startsWith(`${year}-`)) {
    throw createHttpError(422, 'Période source de la moyenne journalière de rejet invalide.')
  }
}

export function validateTerritorialIngestion(input) {
  const value = validated(ingestionSchema, input)
  const names = new Set()
  for (const point of value.workbook?.points ?? []) {
    const key = point.name.normalize('NFKC').toLowerCase()
    if (names.has(key) || point.identifiers.codeAIOT !== value.workbook.code || (point.longitude === null) !== (point.latitude === null)
      || (point.reliable && !point.flowType)) throw createHttpError(422, 'Point de surveillance incohérent.')
    names.add(key)
    const lastEnd = new Map()
    for (const row of point.measures) {
      if (row.dailyRatePeriod) validateDailyRatePeriod(row, point.flowType, value.year)
      const series = JSON.stringify([row.type, row.meter])
      if (row.start > row.end || !row.start.startsWith(`${value.year}-`) || !row.end.startsWith(`${value.year}-`)
        || (row.type === 'index' && (!row.meter || row.start !== row.end))
        || (lastEnd.has(series) && row.start <= lastEnd.get(series))) {
        throw createHttpError(422, 'Période, ordre ou compteur de la mesure invalide.')
      }
      lastEnd.set(series, row.end)
    }
  }
  return value
}
