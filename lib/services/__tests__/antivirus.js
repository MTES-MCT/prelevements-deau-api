import {Buffer} from 'node:buffer'
import {createHash} from 'node:crypto'
import {Readable} from 'node:stream'
import test from 'ava'
import express from 'express'
import supertest from 'supertest'
import errorHandler from '../../util/error-handler.js'
import {readFileBytes, scanFile} from '../antivirus.js'
import {uploadDocumentToS3} from '../document.js'

const buffer = Buffer.from('Pièce synthétique.')
const env = {CLAMAV_URL: 'https://scanner.example', CLAMAV_INVOKE_TOKEN: 'test', CLAMAV_SCW_AUTH_TOKEN: 'invocation-test'}
const clean = {
  status: 'clean', bytes: buffer.length, sha256: createHash('sha256').update(buffer).digest('hex'),
  engineVersion: '1.5', signatureVersion: '123', signatureUpdatedAt: new Date().toISOString()
}

test('envoie uniquement les octets au scanner authentifié', async t => {
  await scanFile(buffer, {env, async request(body, {url, headers}) {
    t.is(body, buffer)
    t.is(url.href, 'https://scanner.example/scan')
    t.deepEqual(headers, {
      'Content-Type': 'application/octet-stream', 'Content-Length': buffer.length,
      Authorization: 'Bearer test', 'X-Auth-Token': 'invocation-test'
    })
    return clean
  }})
})

for (const [description, changes, statusCode] of [
  ['infecté', {status: 'infected'}, 422],
  ['impossible à analyser', {status: 'unscannable'}, 422],
  ['inconnu', {status: 'other'}, 503],
  ['hash différent', {sha256: '0'.repeat(64)}, 503],
  ['taille différente', {bytes: 0}, 503],
  ['signatures périmées', {signatureUpdatedAt: '2000-01-01'}, 503],
  ['signatures futures', {signatureUpdatedAt: '2099-01-01'}, 503],
  ['moteur absent', {engineVersion: ''}, 503],
  ['version des signatures absente', {signatureVersion: ''}, 503]
]) {
  test(`refuse le verdict : ${description}`, async t => {
    const error = await t.throwsAsync(scanFile(buffer, {env, request: async () => ({...clean, ...changes})}))
    t.is(error.statusCode, statusCode)
  })
}

test('refuse le dépôt avant tout accès au stockage en cas de configuration absente', async t => {
  const error = await t.throwsAsync(uploadDocumentToS3({buffer, scan: file => scanFile(file, {env: {}}), s3() {
    throw new Error('Le stockage ne doit pas être appelé')
  }}))
  t.is(error.statusCode, 503)
})

test('limite les octets réellement reçus et refuse un fichier vide', async t => {
  const error = await t.throwsAsync(readFileBytes(Readable.from([buffer, buffer]), buffer.length))
  t.is(error.statusCode, 413)
  const empty = await t.throwsAsync(scanFile(Buffer.alloc(0), {env}))
  t.is(empty.statusCode, 422)
})

test('le front peut relancer un dépôt uniquement après un échec antivirus explicite', async t => {
  const app = express()
  app.post('/document', async () => scanFile(buffer, {env: {}}))
  app.use(errorHandler)
  const response = await supertest(app).post('/document')
  t.is(response.status, 503)
  t.is(response.body.code, 503)
  t.is(response.body.errorCode, 'ANTIVIRUS_UNAVAILABLE')
  t.is(response.headers['retry-after'], '5')
})
