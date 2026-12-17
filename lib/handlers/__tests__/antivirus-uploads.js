import {Buffer} from 'node:buffer'
import {createHash, createHmac} from 'node:crypto'
import test from 'ava'
import {prisma} from '../../../db/prisma.js'
import {validateDeclarationFile} from '../../services/orchestration-client.js'
import {createDeclarationHandler, prepareDeclarationUploadHandler, validateDeclarationFilesHandler} from '../declarations.js'
import {createDocument} from '../../services/document.js'
import {scanUploadedFiles} from '../../services/antivirus.js'

const userId = '11111111-1111-4111-8111-111111111111'
const file = (content = 'document sain') => ({buffer: Buffer.from(content), originalname: 'document.pdf', mimetype: 'application/pdf'})
const configuration = {NODE_ENV: 'production', CLAMAV_URL: 'https://scanner.example.test', CLAMAV_INVOKE_TOKEN: 'synthetic-token'}

function stub(t, object, key, replacement) {
  const original = object[key]
  object[key] = replacement
  t.teardown(() => { object[key] = original })
}

function scanner(calls, outcome) {
  return files => scanUploadedFiles(files, {env: configuration, async scanFile(buffer) {
    calls.push('scan')
    if (outcome === 'unavailable') throw new Error('private transport details')
    return {status: buffer.toString().includes('refusé') ? outcome : 'clean',
      engineVersion: '1.4.6', signatureVersion: '30000', signatureUpdatedAt: new Date().toISOString(),
      sha256: createHash('sha256').update(buffer).digest('hex')}
  }})
}

for (const [outcome, expectedStatus] of [['infected', 422], ['unscannable', 422], ['unavailable', 503]]) {
  test.serial(`une déclaration ${outcome} ne crée aucun dossier, fichier ou notification`, async t => {
    const calls = []
    stub(t, prisma.declarant, 'findUnique', async () => { calls.push('permissions'); return {declarantRole: 'PRELEVEUR'} })
    stub(t, prisma.declarantDeclarationType, 'findFirst', async () => {
      calls.push('type')
      return {declarationType: {id: 'type', code: 'template-file', name: 'Modèle', version: 1, isAvailable: true}}
    })
    stub(t, prisma.declaration, 'create', async () => { t.fail('No declaration may be created before every scan passes') })
    stub(t, prisma.declarationFile, 'create', async () => { t.fail('No file may be persisted') })
    stub(t, globalThis, 'fetch', async () => { t.fail('No orchestration request may be sent') })
    const scanFiles = scanner(calls, outcome)
    let failure
    await createDeclarationHandler({body: {type: 'template-file'}, files: [file(), file('document refusé')],
      user: {id: userId, role: 'DECLARANT'}}, {status() { t.fail('No successful response') }}, error => { failure = error },
    {scanFiles: (_req, _res, files) => scanFiles(files)})
    t.is(failure.status, expectedStatus)
    t.is(calls.filter(call => call === 'scan').length, 2)
    t.true(calls.lastIndexOf('permissions') < calls.indexOf('scan'))
    t.true(calls.indexOf('type') < calls.indexOf('scan'))
  })

  test.serial(`un document ${outcome} n’est ni stocké ni créé`, async t => {
    const calls = []
    stub(t, prisma.resourceDocument, 'create', async () => { t.fail('No document may be persisted') })
    const error = await t.throwsAsync(createDocument({
      payload: {nature: 'Autorisation IOTA', signatureDate: '2026-11-10'},
      file: file('document refusé'), declarantUserId: userId, user: {id: userId, role: 'ADMIN'},
      s3() { t.fail('No S3 upload before antivirus acceptance') }, scanFiles: scanner(calls, outcome)
    }))
    t.is(error.status, expectedStatus)
    t.deepEqual(calls, ['scan'])
  })
}

test.serial('les autorisations et validations du dépôt précèdent toujours l’analyse', async t => {
  const deniedFile = file('document refusé')
  stub(t, prisma.declarant, 'findUnique', async () => null)
  let failure
  await createDeclarationHandler({body: {type: 'template-file'}, files: [deniedFile], user: {id: userId}}, {},
    error => { failure = error }, {scanFiles: async () => t.fail('Unauthorized uploads must not reach scanner')})
  t.is(failure.status, 404)
  const error = await t.throwsAsync(createDocument({payload: {}, file: deniedFile, declarantUserId: userId,
    scanFiles: async () => t.fail('Invalid documents must not reach scanner')}))
  t.is(error.statusCode, 400)
})

test.serial('un document sain est analysé avant son stockage et sa création', async t => {
  const calls = []
  const uploaded = file()
  stub(t, prisma.resourceDocument, 'create', async ({data}) => {
    calls.push('database')
    return data
  })
  const result = await createDocument({
    payload: {nature: 'Autorisation IOTA', signatureDate: '2026-11-10'},
    file: uploaded, declarantUserId: userId, user: {id: userId, role: 'ADMIN'},
    s3: () => ({async uploadObject(_key, buffer) {
      calls.push('storage')
      t.is(buffer, uploaded.buffer)
    }}),
    scanFiles: scanner(calls, 'clean')
  })
  t.deepEqual(calls, ['scan', 'storage', 'database'])
  t.is(result.filename, 'document.pdf')
  t.is(result.declarantUserId, userId)
})

test('la préparation du dépôt exige un format autorisé pour le déclarant connecté', async t => {
  const request = {user: {id: userId}}
  let failure
  await prepareDeclarationUploadHandler(request, {}, error => { failure = error }, {
    listAllowedTypes: async id => { t.is(id, userId); return [] },
    prepare: () => t.fail('Le scanner ne doit pas être contacté')
  })
  t.is(failure.status, 403)

  const calls = []
  await prepareDeclarationUploadHandler(request, {
    status(code) { calls.push(code); return this },
    end() { calls.push('end') }
  }, t.fail, {
    listAllowedTypes: async id => { t.is(id, userId); return [{code: 'reunion_multi_param'}] },
    prepare: async () => { calls.push('prepare') }
  })
  t.deepEqual(calls, ['prepare', 204, 'end'])
})

test('la validation Réunion signe les octets et le format et refuse les réponses incomplètes', async t => {
  const env = {ORCHESTRATION_BASE_URL: 'https://orchestration.example.test', ORCHESTRATION_WEBHOOK_SECRET: 'test'}
  const buffer = Buffer.from([1, 0, 245, 204, 11, 0])
  const report = {version: '2.0.0', errors: [{severity: 'warning', code: 'DEMO', message: 'Avertissement', row: 25}]}
  const send = async (url, options) => {
    const type = new URL(url).searchParams.get('type')
    t.is(new URL(url).pathname, '/hooks/declarations/validate')
    t.is(options.body, buffer)
    t.is(options.headers['X-PLE-Signature'], createHmac('sha256', 'test').update(type + '\n').update(buffer).digest('hex'))
    return {ok: true, json: async () => report}
  }
  await Promise.all(['reunion_multi_param', 'reunion-camion-citerne', 'aep-zre', 'icpe-hors-zre', 'camion-citerne']
    .map(async type => t.deepEqual(await validateDeclarationFile({type, buffer}, {env, send}), report)))
  t.is(await validateDeclarationFile({type: 'template-file', buffer}, {env, send}), null)
  const input = {type: 'reunion_multi_param', buffer}
  const compact = {version: '2.0.0', compact: true, errors: [{...report.errors[0], count: 1000}]}
  const sendCompact = async () => ({ok: true, json: async () => compact})
  t.deepEqual(await validateDeclarationFile(input, {env, send: sendCompact}), compact)
  compact.errors[0].count = 0
  await t.throwsAsync(validateDeclarationFile(input, {env, send: sendCompact}))
  await t.throwsAsync(validateDeclarationFile(input, {env: {}, send}))
  await t.throwsAsync(validateDeclarationFile(input, {env, send: async () => ({ok: true, json: async () => ({})})}))
  await t.throwsAsync(validateDeclarationFile(input, {env, send: async () => ({ok: false, status: 503})}))
})

test.serial('les fichiers sont revérifiés côté serveur avant toute création, y compris si un faux rapport est envoyé', async t => {
  const calls = []
  const type = 'reunion_multi_param'
  stub(t, prisma.declarant, 'findUnique', async () => ({declarantRole: 'PRELEVEUR'}))
  stub(t, prisma.declarantDeclarationType, 'findFirst', async () => ({
    declarationType: {id: 'type', code: type, name: 'Mesures', version: 1, isAvailable: true}
  }))
  stub(t, prisma.declaration, 'create', async () => { t.fail('Pas d’écriture avant le contrôle complet') })
  const req = {user: {id: userId}, body: {type, validationReport: {errors: []}},
    files: [file('warning'), file('error')].map(entry => ({...entry, originalname: 'fichier.xlsx'}))}
  const options = {
    scanFiles: async () => { calls.push('antivirus') },
    validateFile: async ({buffer}) => {
      const severity = buffer.toString()
      calls.push(severity)
      return {version: '2.0.0', errors: [{code: 'SYNTH', message: 'Test', severity}]}
    },
    storageClient: () => { t.fail('Pas de stockage avant le contrôle complet') }
  }
  let rejected
  await validateDeclarationFilesHandler({...req, files: [file()]}, {}, error => { rejected = error }, options)
  t.is(rejected.status, 422)
  t.deepEqual(calls, [])
  let preview
  await validateDeclarationFilesHandler(req, {json(data) { preview = data }}, t.fail, options)
  t.deepEqual(preview.data.files.map(row => row.validationReport.errors[0].severity), ['warning', 'error'])
  let failure
  await createDeclarationHandler(req, {}, error => { failure = error }, options)
  t.is(failure.status, 422)
  t.deepEqual(calls, ['antivirus', 'warning', 'error', 'antivirus', 'warning', 'error'])
  await createDeclarationHandler(req, {}, error => { failure = error }, {...options,
    validateFile: async () => { throw new Error('Détail privé') }})
  t.is(failure.status, 503)
  t.false(failure.message.includes('privé'))
})

test.serial('la soumission Réunion relit les droits et contrôle uniquement les fichiers sans prévalidation valide', async t => {
  const type = 'reunion_multi_param'
  const calls = []
  let allowed = true
  stub(t, prisma.declarant, 'findUnique', async () => ({declarantRole: 'PRELEVEUR'}))
  stub(t, prisma.declarantDeclarationType, 'findFirst', async () => allowed
    ? {declarationType: {id: 'type', code: type, name: 'Mesures', version: 1, isAvailable: true}} : null)
  const options = {
    scanFiles: (_req, _res, files) => scanner(calls, 'clean')(files),
    validateFile: async ({buffer}) => {
      calls.push(buffer.toString())
      return {version: '1', errors: [{severity: buffer.toString() === 'bloqué' ? 'error' : 'warning'}]}
    },
    storageClient: () => t.fail('Aucune écriture avec un fichier en erreur')
  }
  const files = ['inchangé', 'original', 'bloqué'].map((value, i) => ({...file(value), originalname: i + '.xlsx'}))
  const req = {user: {id: userId}, authToken: 'session', body: {type}, files, auditEventId: 'audit'}
  await validateDeclarationFilesHandler(req, {json() {}}, t.fail, options)
  t.deepEqual(calls.splice(0), ['scan', 'scan', 'scan', 'inchangé', 'original', 'bloqué'])
  let failure
  const submit = () => createDeclarationHandler(req, {}, error => { failure = error }, options)
  allowed = false
  await submit()
  t.is(failure.status, 403)
  t.deepEqual(calls, [])
  allowed = true
  files[1].buffer = Buffer.from('modifié')
  files.reverse()
  await submit()
  t.is(failure.status, 422)
  t.deepEqual(calls.splice(0), ['scan', 'scan', 'bloqué', 'modifié'])
  t.deepEqual(req.auditContext.metadata.antivirus.files.map(item => item.sha256),
    files.map(item => createHash('sha256').update(item.buffer).digest('hex')))
  await submit()
  t.deepEqual(calls, ['scan', 'scan', 'scan', 'bloqué', 'modifié', 'inchangé'])
})
