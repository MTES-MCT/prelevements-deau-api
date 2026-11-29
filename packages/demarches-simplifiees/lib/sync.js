/* eslint-disable no-await-in-loop */

import hashObject from 'hash-object'

import {fetchData} from './graphql/request.js'
import {transformUrlsDeep, getAttachmentObjectKey} from './files.js'
import {readDatabase, writeDatabase, writeDossier} from './database.js'

export async function * fetchDossiersGenerator(demarcheNumber, {includeChamps = true, cursor = null} = {}) {
  const variables = {
    demarcheNumber,
    first: 100,
    includeDossiers: true,
    includeChamps
  }

  if (cursor) {
    variables.after = cursor
  }

  const {demarche: {dossiers}} = await fetchData('getDemarche', variables)

  for (const dossier of dossiers.nodes) {
    yield dossier
  }

  if (dossiers.pageInfo.hasNextPage) {
    yield * fetchDossiersGenerator(demarcheNumber, {includeChamps, cursor: dossiers.pageInfo.endCursor})
  }
}

async function computeHash(dossier) {
  return hashObject(dossier, {algorithm: 'sha256'}).slice(0, 7)
}

async function downloadAndStore(originalUrl, objectKey, {s3, downloadAndScan}) {
  if (await s3.objectExists(objectKey)) {
    return
  }

  const buffer = await downloadAndScan(originalUrl)
  await s3.uploadObject(objectKey, buffer)
}

class SyncProcess {
  constructor(demarcheNumber, {s3, onDossier, downloadAndScan, fetchDossiers}) {
    this.downloadAndScan = downloadAndScan
    this.fetchDossiers = fetchDossiers
    this.demarcheNumber = demarcheNumber
    this.s3 = s3
    this.onDossier = onDossier || (() => {
      // Aucun traitement additionnel demandé.
    })
    this.database = null
    this.databaseChanges = 0
  }

  async exec() {
    await this.initDatabase()

    let failedDossiers = 0
    for await (const rawDossier of this.fetchDossiers(this.demarcheNumber)) {
      const {pdf, ...rest} = rawDossier
      const attachmentsCollector = new Map()
      const dossier = transformUrlsDeep(rest, attachmentsCollector)
      const dossierHash = await computeHash(dossier)

      const dbEntry = {
        number: dossier.number,
        hash: dossierHash,
        state: dossier.state,
        attachments: [...attachmentsCollector.keys()]
      }

      const existingEntry = this.database.get(dossier.number)

      if (existingEntry && existingEntry.hash === dossierHash) {
        await this.onDossier({...existingEntry, dossier, isUpdated: false})
        continue
      }

      try {
        for (const [storageKey, fileEntry] of attachmentsCollector.entries()) {
          if (existingEntry?.attachments.includes(storageKey)) {
            continue
          }

          const objectKey = getAttachmentObjectKey(this.demarcheNumber, dossier.number, storageKey)
          await downloadAndStore(fileEntry.url, objectKey, this)
        }
      } catch (error) {
        // La prochaine synchronisation reprendra ce dossier, y compris les pièces déjà transférées.
        // Ne pas journaliser l'URL signée ou le contenu du document.
        console.error(`Démarche ${this.demarcheNumber}, dossier ${dossier.number} : pièce jointe non importée (statut ${error.statusCode ?? 'inconnu'}).`)
        if (error.statusCode === 503) {
          await this.saveDatabase()
          throw error
        }

        failedDossiers++
        continue
      }

      await writeDossier(this.s3, this.demarcheNumber, dossier)

      // Delete old attachments

      if (existingEntry) {
        await Promise.all(
          existingEntry.attachments
            .filter(storageKey => !attachmentsCollector.has(storageKey))
            .map(storageKey =>
              this.s3.deleteObject(getAttachmentObjectKey(this.demarcheNumber, dossier.number, storageKey), true)))
      }

      await this.onDossier({...dbEntry, dossier, isUpdated: true})
      this.database.set(dossier.number, dbEntry)
      this.databaseChanges++
      if (this.databaseChanges > 20) {
        await this.saveDatabase()
      }
    }

    await this.saveDatabase()
    if (failedDossiers > 0) {
      throw new Error(`${failedDossiers} dossier(s) de la démarche ${this.demarcheNumber} à reprendre après un échec d’import de pièce jointe.`)
    }
  }

  async initDatabase() {
    this.database = new Map()

    try {
      const {dossiers} = await readDatabase(this.s3, this.demarcheNumber)

      for (const dossier of dossiers) {
        this.database.set(dossier.number, dossier)
      }
    } catch (error) {
      if (error.name !== 'NoSuchKey' && error.name !== 'NotFound' && error.$metadata?.httpStatusCode !== 404) {
        throw error
      }
    }

    this.databaseChanges = 0
  }

  async saveDatabase() {
    if (!this.databaseChanges) {
      return
    }

    await writeDatabase(this.s3, this.demarcheNumber, {
      dossiers: [...this.database.values()]
    })

    this.databaseChanges = 0
  }
}

export async function sync(demarcheNumber, {s3, onDossier, downloadAndScan, fetchDossiers = fetchDossiersGenerator} = {}) {
  if (typeof downloadAndScan !== 'function') {
    throw new TypeError('Le téléchargement des pièces jointes nécessite une analyse antivirus.')
  }

  const process = new SyncProcess(demarcheNumber, {s3, onDossier, downloadAndScan, fetchDossiers})
  await process.exec()
}
