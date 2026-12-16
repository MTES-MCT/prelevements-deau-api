import assert from 'node:assert/strict'
import {setTimeout as sleep} from 'node:timers/promises'
import {pathToFileURL} from 'node:url'
import {isDeepStrictEqual} from 'node:util'
import {assertNamespace, IMAGE_NAME, PROJECT_ID, REGISTRY} from './configuration.mjs'

const api = 'https://api.scaleway.com/containers/v1/regions/fr-par'
const containerId = '7a5084c6-50ad-42e4-a126-180b2130643e'
const namespaceId = '96f14c0d-d422-439d-8091-f7f48291054f'
const endpoint = 'https://reunionpartageonslea96f14c0d-reunion-upload-antivirus.functions.fnc.fr-par.scw.cloud'
const namespaceConfig = {environment: 'reunion', namespaceId, namespaceName: 'reunion-partageons-leau-antivirus'}

function checkContainer(container) {
  assert.equal(container.id, containerId)
  assert.equal(container.namespace_id, namespaceId)
  assert.equal(container.name, 'reunion-upload-antivirus')
  assert.equal(container.region, 'fr-par')
  assert.equal(container.privacy, 'private')
  assert.equal(container.https_connections_only, true)
  assert.equal(container.public_endpoint, endpoint)
  assert.equal(container.min_scale, 0)
  assert.equal(container.max_scale, 1)
  assert.deepEqual(Object.keys(container.environment_variables), [])
  assert.deepEqual(Object.keys(container.secret_environment_variables), [])
}

export async function refreshReunion(env = process.env, {fetchRequest = fetch, wait = sleep} = {}) {
  assert.equal(env.SCW_DEFAULT_PROJECT_ID, PROJECT_ID)
  assert.equal(env.CLAMAV_REUNION_NAMESPACE_ID, namespaceId)
  assert(env.SCW_SECRET_KEY, 'Scaleway deployment credential required')
  const image = env.IMAGE_REF ?? ''
  const prefix = `${REGISTRY}/${IMAGE_NAME}@`
  assert(image.startsWith(prefix) && /^sha256:[a-f0-9]{64}$/.test(image.slice(prefix.length)), 'Validated immutable scanner image required')

  async function request(path, update) {
    const response = await fetchRequest(api + path, {method: update ? 'PATCH' : 'GET',
      headers: {'X-Auth-Token': env.SCW_SECRET_KEY, 'Content-Type': 'application/json'},
      ...(update && {body: JSON.stringify(update)}), redirect: 'error', signal: AbortSignal.timeout(30000)})
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`Scaleway ${path}: HTTP ${response.status}`)
    }
    return response.json()
  }

  async function readNamespace() {
    const namespace = await request(`/namespaces/${namespaceId}`)
    assertNamespace(namespace, namespaceConfig)
    assert(namespace.secret_environment_variables.CLAMAV_INVOKE_TOKEN, 'Scanner invocation secret missing')
    return namespace
  }

  const before = await readNamespace()
  const path = `/containers/${containerId}`
  let current = await request(path)
  checkContainer(current)
  assert.equal(current.status, 'ready', 'Previous scanner deployment must finish first')
  const previousImage = current.image
  if (previousImage !== image) {
    await request(path, {image})
    for (let attempt = 0; attempt < 90; attempt++) {
      // eslint-disable-next-line no-await-in-loop
      current = await request(path)
      checkContainer(current)
      assert(!['error', 'locked', 'deleting'].includes(current.status), 'Réunion scanner deployment failed')
      if (current.status === 'ready' && current.image === image) break
      // eslint-disable-next-line no-await-in-loop
      await wait(5000)
    }
  }

  assert.equal(current.status, 'ready', 'Réunion scanner deployment deadline exceeded')
  assert.equal(current.image, image)
  const after = await readNamespace()
  assert(isDeepStrictEqual(before.secret_environment_variables, after.secret_environment_variables), 'Scanner namespace secret changed')
  const response = await fetchRequest(`${endpoint}/scan`, {method: 'POST', headers: {'Content-Type': 'application/octet-stream'},
    body: 'anonymous access check', redirect: 'error', signal: AbortSignal.timeout(30000)})
  await response.body?.cancel()
  assert([401, 403].includes(response.status), `Anonymous scanner request must be denied (HTTP ${response.status})`)
  return {containerId, previousImage, image, status: current.status, anonymousStatus: response.status}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(await refreshReunion()))
}
