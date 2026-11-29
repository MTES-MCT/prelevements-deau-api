import {Buffer} from 'node:buffer'
import test from 'ava'
import {sync} from '../sync.js'

function storage() {
  const objects = new Map()
  return {
    objects,
    objectExists: async key => objects.has(key),
    async downloadObject(key) {
      if (!objects.has(key)) {
        throw Object.assign(new Error('Absent'), {name: 'NoSuchKey'})
      }

      return objects.get(key)
    },
    async uploadObject(key, buffer) {
      objects.set(key, buffer)
    },
    deleteObject: async key => objects.delete(key)
  }
}

function dossier(number, checksum) {
  return {number, state: 'test', file: {filename: 'test.csv', checksum, url: checksum}}
}

test('un refus conserve la version précédente, laisse les autres dossiers avancer et permet la reprise', async t => {
  const s3 = storage()
  const received = []
  const scanned = []
  let rejected
  const run = dossiers => sync(1, {
    s3, fetchDossiers: () => dossiers,
    onDossier: async ({number, isUpdated}) => received.push([number, isUpdated]),
    async downloadAndScan(url) {
      scanned.push(url)
      if (url === rejected) {
        throw Object.assign(new Error('Pièce refusée'), {statusCode: 422})
      }

      return Buffer.from(url)
    }
  })

  const previous = dossier(42, 'original')
  const changed = dossier(42, 'nouveau')
  const other = dossier(43, 'autre')
  await run([previous])
  const previousFile = [...s3.objects.keys()].find(key => key.includes('/attachments/'))
  const dossierKey = 'demarche-1/dossiers/42/dossier.json'
  const previousVersion = s3.objects.get(dossierKey)
  rejected = 'nouveau'
  await t.throwsAsync(run([changed, other]), {message: /1 dossier/v})
  t.is(s3.objects.get(dossierKey), previousVersion)
  t.true(s3.objects.has(previousFile))
  t.deepEqual(received, [[42, true], [43, true]])

  rejected = undefined
  await run([changed, other])
  await run([changed, other])
  t.false(s3.objects.has(previousFile))
  t.deepEqual(scanned, ['original', 'nouveau', 'autre', 'nouveau'])
  t.deepEqual(received.slice(2), [[42, true], [43, false], [42, false], [43, false]])
})

test('une panne antivirus conserve le dernier point de reprise sans publier la pièce', async t => {
  const s3 = storage()
  const run = () => sync(1, {
    s3, fetchDossiers: () => [dossier(42, 'a'), dossier(43, 'b')],
    async downloadAndScan(url) {
      if (url === 'b') {
        throw Object.assign(new Error('Indisponible'), {statusCode: 503})
      }

      return Buffer.from(url)
    }
  })

  await t.throwsAsync(run(), {message: 'Indisponible'})
  const database = JSON.parse(s3.objects.get('demarche-1/database.json').toString())
  t.deepEqual(database.dossiers.map(entry => entry.number), [42])
  t.false([...s3.objects.keys()].some(key => key.includes('/43/')))
})
