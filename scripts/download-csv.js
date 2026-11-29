#!/usr/bin/env node

import 'dotenv/config'

import path from 'node:path'
import {mkdir, mkdtemp, rename, rm, writeFile} from 'node:fs/promises'
import process from 'node:process'
import {fileURLToPath} from 'node:url'
import {downloadAndScanFile} from '../lib/services/download-file.js'

const {CSV_SOURCE_URL} = process.env

const filenames = [
  'beneficiaire-email.csv',
  'document.csv',
  'exploitation-regle.csv',
  'exploitation.csv',
  'point-prelevement.csv',
  'regle.csv',
  'exploitation-usage.csv',
  'exploitation-serie.csv',
  'serie-donnees.csv',
  'resultat-suivi.csv',
  'bnpe.csv',
  'bss.csv',
  'commune.csv',
  'exploitation-document.csv',
  'me-continentales-bv.csv',
  'bv-bdcarthage.csv',
  'meso.csv',
  'ouvrage-bnpe.csv'
]

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const dataDir = path.join(__dirname, '..', 'data')

await mkdir(dataDir, {recursive: true})

// Préparer le lot hors des chemins d'import pour conserver les CSV précédents en cas de refus.
const staging = await mkdtemp(path.join(dataDir, '.csv-'))
try {
  for (const filename of filenames) {
    // eslint-disable-next-line no-await-in-loop
    const buffer = await downloadAndScanFile(`${CSV_SOURCE_URL}/${filename}`)
    // eslint-disable-next-line no-await-in-loop
    await writeFile(path.join(staging, filename), buffer)
  }

  for (const filename of filenames) {
    // eslint-disable-next-line no-await-in-loop
    await rename(path.join(staging, filename), path.join(dataDir, filename))
  }
} finally {
  await rm(staging, {recursive: true, force: true})
}
