import '../lib/config/env.js'
import process from 'node:process'
import {parseArgs} from 'node:util'
import {mkdtemp, mkdir} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {prisma, pgPool} from '../db/prisma.js'
import {discoverSites, fetchGidafWorkbook} from './gidaf-pdo/discovery.js'
import {parseGidafWorkbook} from './gidaf-pdo/workbook.js'
import {reconcileGidafSite} from './gidaf-pdo/storage.js'
import {runGidafPilot, saveReport} from './gidaf-pdo/report.js'

const usage = 'node scripts/import-gidaf-pdo.js --zone <code ou UUID> --annee <AAAA> [--dry-run | --apply] [--sortie <nouveau répertoire>]'

try {
  const {values} = parseArgs({options: {
    zone: {type: 'string'},
    annee: {type: 'string'},
    'dry-run': {type: 'boolean'},
    apply: {type: 'boolean'},
    sortie: {type: 'string'},
    help: {type: 'boolean'}
  }})
  if (values.help) {
    console.log(usage)
  } else {
    if (!values.zone?.trim() || !/^\d{4}$/.test(values.annee ?? '') || (values.apply && values['dry-run'])) {
      throw new Error(usage)
    }
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL est requis.')
    const apply = values.apply === true
    const year = Number(values.annee)
    const directory = values.sortie ? path.resolve(values.sortie) : await mkdtemp(path.join(tmpdir(), 'pe-gidaf-pdo-'))
    if (values.sortie) await mkdir(directory, {mode: 0o700})
    const [{database}] = await prisma.$queryRaw`SELECT current_database() AS database`
    console.log(`${apply ? 'Application' : 'Simulation'} GIDAF PDO · ${database} · ${values.zone} · ${year}`)
    const discovery = await discoverSites(prisma, values.zone)
    console.log(`${discovery.sites.length} établissements dans ${discovery.zone.name}.`)
    const report = await runGidafPilot({
      discovery, database, year, apply, fetchGidafWorkbook, parseGidafWorkbook, reconcile: input => reconcileGidafSite(prisma, input),
      onProgress: (done, total) => {
        if (done % 25 === 0 || done === total) console.log(`${done}/${total} établissements traités`)
      }
    })
    await saveReport(directory, report)
    console.log(JSON.stringify({bilan: directory, ...report.summary}))
    if (report.summary.errors) process.exitCode = 1
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
} finally {
  await prisma.$disconnect()
  await pgPool.end()
}
