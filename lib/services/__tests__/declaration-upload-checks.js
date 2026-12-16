import {Buffer} from 'node:buffer'
import {createHash} from 'node:crypto'
import test from 'ava'
import {MAX_SIGNATURE_AGE_MS} from '../antivirus.js'
import {checkDeclarationFiles} from '../declaration-upload-checks.js'

function setup(session) {
  const req = {authToken: session, user: {id: 'user'}, auth: {actor: {id: 'actor'}}}
  const file = {buffer: Buffer.from('mesures'), originalname: 'releves.xlsx', mimetype: 'application/octet-stream'}
  const context = {files: [file], type: 'reunion_camion_citerne', declarantUserId: 'target', allowedDeclarationType: {id: 'format', version: 1}}
  const calls = []
  const options = {
    async scanFiles(_req, _res, files) {
      calls.push('scan')
      return {files: files.map(({buffer}) => ({
        sha256: createHash('sha256').update(buffer).digest('hex'),
        signatureUpdatedAt: new Date().toISOString()
      }))}
    },
    async validateFile() {
      calls.push('valider')
      return {version: '1', errors: [{severity: 'warning', message: 'Contrôler la ligne 2'}]}
    }
  }
  const check = (preview = false) => checkDeclarationFiles(req, {}, {...context, preview}, options)
  return {req, context, file, options, calls, check}
}

test.serial('les rapports prévalidés sont privés, indépendants du client et consommés une seule fois', async t => {
  const {check, req, calls} = setup(t.title)
  const reports = await check(true)
  reports[0].errors.length = 0
  req.body = {validationReport: reports[0]}
  t.is((await check())[0].errors[0].message, 'Contrôler la ligne 2')
  t.deepEqual(calls, ['scan', 'valider'])
  await check()
  t.deepEqual(calls, ['scan', 'valider', 'scan', 'valider'])
})

for (const [label, change] of Object.entries({
  session({req}) { req.authToken = 'autre' },
  acteur({req}) { req.auth.actor.id = 'autre' },
  utilisateur({req}) { req.user.id = 'autre' },
  déclarant({context}) { context.declarantUserId = 'autre' },
  version({context}) { context.allowedDeclarationType.version = 2 },
  format({context}) { context.type = 'reunion_multi_param' },
  nom({file}) { file.originalname = 'nouveau.xlsx' },
  octets({file}) { file.buffer[1]++ }
})) {
  test.serial('nouveau contrôle si changement de ' + label, async t => {
    const sample = setup(t.title)
    await sample.check(true)
    change(sample)
    await sample.check()
    t.deepEqual(sample.calls, ['scan', 'valider', 'scan', 'valider'])
  })
}

test.serial('un scan omis ou une signature périmée ne permettent aucune réutilisation', async t => {
  for (const result of [{skipped: true}, {signatureUpdatedAt: new Date(Date.now() - MAX_SIGNATURE_AGE_MS - 1).toISOString()}]) {
    const {check, options, calls} = setup(t.title)
    const scan = options.scanFiles
    options.scanFiles = async (...args) => {
      const {files} = await scan(...args)
      return result.skipped ? result : {files: [{...files[0], ...result}]}
    }
    // eslint-disable-next-line no-await-in-loop
    await check(true)
    options.scanFiles = scan
    // eslint-disable-next-line no-await-in-loop
    await check()
    t.deepEqual(calls, ['scan', 'valider', 'scan', 'valider'])
  }
})

test.serial('une prévalidation expire au bout de cinq minutes', async t => {
  const {check, calls} = setup(t.title)
  const now = Date.now
  t.teardown(() => { Date.now = now })
  await check(true)
  Date.now = () => now() + 300_000
  await check()
  t.deepEqual(calls, ['scan', 'valider', 'scan', 'valider'])
})
