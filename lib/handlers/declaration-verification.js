import Joi from 'joi'
import createHttpError from 'http-errors'
import {prisma} from '../../db/prisma.js'
import {resourceIdSchema} from '../validation/resource-id.js'
import {changeVerification} from '../services/declaration-verification.js'

const verificationSchema = Joi.object({
  action: Joi.string().valid('VERIFY', 'CLARIFY', 'UNDO', 'NOTE').required(),
  revision: Joi.number().integer().min(0).required(),
  note: Joi.string().trim().max(4000).when('action', {is: 'NOTE', then: Joi.required(), otherwise: Joi.allow('')})
}).required()

export async function changeVerificationHandler(req, res, next) {
  try {
    const {declarationId} = req.params
    const {value, error} = verificationSchema.validate(req.body)
    if (resourceIdSchema.required().validate(declarationId).error || error) {
      throw createHttpError(400, 'Identifiant, action, note ou révision de vérification invalide.')
    }
    const data = await prisma.$transaction(tx => changeVerification(tx, {...value, user: req.user, declarationId}),
      {timeout: 60_000, maxWait: 10_000})
    res.json({success: true, data})
  } catch (error) {
    next(error)
  }
}
