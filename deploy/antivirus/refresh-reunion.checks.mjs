import assert from 'node:assert/strict'
import test from 'node:test'
import {PROJECT_ID, REGISTRY} from './configuration.mjs'
import {refreshReunion} from './refresh-reunion.mjs'

const namespaceId = '96f14c0d-d422-439d-8091-f7f48291054f'
const id = '7a5084c6-50ad-42e4-a126-180b2130643e'
const endpoint = 'https://reunionpartageonslea96f14c0d-reunion-upload-antivirus.functions.fnc.fr-par.scw.cloud'
const image = character => `${REGISTRY}/upload-antivirus@sha256:${character.repeat(64)}`

function fixture({namespace = {}, container = {}, env = {}, anonymousStatus = 403, rotate = false} = {}) {
  const config = {CLAMAV_REUNION_NAMESPACE_ID: namespaceId, SCW_DEFAULT_PROJECT_ID: PROJECT_ID,
    SCW_SECRET_KEY: 'test-only', IMAGE_REF: image('a'), ...env}
  const scanner = {id, name: 'reunion-upload-antivirus', region: 'fr-par', namespace_id: namespaceId, privacy: 'private',
    min_scale: 0, max_scale: 1, public_endpoint: endpoint, https_connections_only: true, environment_variables: {},
    secret_environment_variables: {}, status: 'ready', image: image('b'), ...container}
  const updates = []
  const fetchRequest = async (url, options) => {
    assert.equal(options.redirect, 'error')
    if (url === `${endpoint}/scan`) {
      assert.equal(options.method, 'POST')
      assert.deepEqual(Object.keys(options.headers), ['Content-Type'])
      return new Response(null, {status: anonymousStatus})
    }
    const path = new URL(url)
    assert.equal(path.origin, 'https://api.scaleway.com')
    assert.equal(options.headers['X-Auth-Token'], config.SCW_SECRET_KEY)
    if (path.pathname === `/containers/v1/regions/fr-par/namespaces/${namespaceId}`) {
      assert.equal(options.method, 'GET')
      return Response.json({id: namespaceId, name: 'reunion-partageons-leau-antivirus', project_id: PROJECT_ID,
        region: 'fr-par', status: 'ready', environment_variables: {APP_ENV: 'reunion'},
        secret_environment_variables: {CLAMAV_INVOKE_TOKEN: rotate && updates.length > 0 ? 'changed' : 'existing'}, ...namespace})
    }
    assert.equal(path.pathname, `/containers/v1/regions/fr-par/containers/${id}`)
    if (options.method === 'PATCH') {
      const update = JSON.parse(options.body)
      updates.push(update)
      Object.assign(scanner, update)
    } else {
      assert.equal(options.method, 'GET')
    }
    return Response.json(scanner)
  }
  return {run: () => refreshReunion(config, {fetchRequest, wait: async () => {}}), updates}
}

test('refreshes only the pinned scanner image and checks the public ingress without credentials', async () => {
  const f = fixture()
  const result = await f.run()
  assert.deepEqual(f.updates, [{image: image('a')}])
  assert.equal(result.previousImage, image('b'))
  assert.equal(result.status, 'ready')
  assert.equal(result.anonymousStatus, 403)
})

test('checks an already deployed digest without restarting the container', async () => {
  const f = fixture({container: {image: image('a')}})
  await f.run()
  assert.deepEqual(f.updates, [])
})

test('rejects wrong target, mutable image or configuration drift before mutation', async () => {
  const cases = [{env: {IMAGE_REF: `${REGISTRY}/upload-antivirus:latest`}}, {env: {CLAMAV_REUNION_NAMESPACE_ID: 'other'}},
    {namespace: {project_id: 'other'}}, {namespace: {environment_variables: {APP_ENV: 'prod'}}},
    {namespace: {secret_environment_variables: {}}}, {container: {id: 'other'}}, {container: {privacy: 'public'}},
    {container: {max_scale: 2}}, {container: {min_scale: 1}}, {container: {status: 'deploying'}},
    {container: {secret_environment_variables: {CLAMAV_INVOKE_TOKEN: 'unexpected'}}}]
  await Promise.all(cases.map(async options => {
    const f = fixture(options)
    await assert.rejects(f.run())
    assert.deepEqual(f.updates, [])
  }))
})

test('fails if the anonymous scan is accepted or the namespace secret changes', async () => {
  await assert.rejects(fixture({anonymousStatus: 200}).run(), /Anonymous scanner request/)
  await assert.rejects(fixture({rotate: true}).run(), /namespace secret changed/)
})
