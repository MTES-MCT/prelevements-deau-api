import process from 'node:process'
import {randomUUID} from 'node:crypto'
import pg from 'pg'
import test from 'ava'
import {requireDisposableDatabase} from '../../util/test-helpers/disposable-database.js'

const integration = process.env.METER_INTEGRATION_TESTS === '1' ? test.serial : test.skip

integration('les requêtes déclarations rendent leur connexion avec son réglage JIT après succès et erreur', async t => {
  requireDisposableDatabase()
  const pool = new pg.Pool({connectionString: process.env.DATABASE_URL, max: 1, options: '-c jit=on'})
  // Exercise the normal application client with exactly one physical connection.
  globalThis.pgPool = pool
  try {
    const {getDeclarationPeriodOptions, getRegisteredPrelevementsByUsage} = await import('../dashboard.js')
    const setting = async () => (await pool.query("SELECT current_setting('jit') AS value")).rows[0].value
    const ids = [randomUUID()]
    t.is(await setting(), 'on')
    const options = await getDeclarationPeriodOptions(ids, 'month')
    t.is(options.length, 1)
    t.deepEqual(await getRegisteredPrelevementsByUsage(ids, 'month', options[0].value), [])
    t.is(await setting(), 'on')
    await t.throwsAsync(getDeclarationPeriodOptions(['invalid-uuid'], 'month'))
    t.is(await setting(), 'on')
  } finally {
    await globalThis.prisma?.$disconnect()
    await pool.end()
  }
})
