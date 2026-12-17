import test from 'ava'
import {withDeclarationDownload} from '../declaration-files.js'
import {createDownloadDisposition} from '../../util/s3.js'

test('les téléchargements de déclaration utilisent le titre du fichier et la clé stockée reste inchangée', async t => {
  const storageKey = 'declarations/exemple/875ab230-clé.xlsx'
  const examples = [
    ['BILAN_DEAL_100.xlsx', 'BILAN_DEAL_100.xlsx'],
    ['953B647A-BILAN_DEAL_100.xlsx', 'BILAN_DEAL_100.xlsx'],
    ['aa112233-1111-4111-8111-111111111111-BILAN_DEAL_100.xlsx', 'BILAN_DEAL_100.xlsx'],
    ['12345678-Débit avril.ods', '12345678-Débit avril.ods']
  ]
  await Promise.all(examples.map(async ([name, expected]) => {
    const file = Object.freeze({filename: name, storageKey})
    const result = await withDeclarationDownload({
      async getPresignedUrl(key, {filename}) {
        t.is(key, storageKey)
        t.is(filename, expected)
        t.regex(createDownloadDisposition(filename), /^attachment;/)
        return 'https://storage.example.test/signed'
      }
    }, file)
    t.deepEqual(result, {filename: expected, storageKey, url: 'https://storage.example.test/signed'})
  }))
})
