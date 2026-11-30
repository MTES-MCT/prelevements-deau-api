import {Buffer} from 'node:buffer'

import {prisma} from '../../db/prisma.js'

async function readDatabaseSnapshot() {
  const [row] = await prisma.$queryRaw`SELECT pg_current_snapshot()::text AS snapshot`
  return row.snapshot
}

// Only shared territorial figures belong here. The handler checks zone access on
// every request and computes personal activity separately. Any database write that
// changes visibility causes a miss, including writes made outside the application.
export function createDashboardStatisticsCache({readSnapshot = readDatabaseSnapshot, maxEntries = 32, maxEntryBytes = 256 * 1024} = {}) {
  const entries = new Map()
  return function startRequest() {
    let initialSnapshot
    return async function read(key, load) {
      initialSnapshot ??= readSnapshot()
      const snapshot = await initialSnapshot
      const previous = entries.get(key)
      if (previous?.snapshot === snapshot) {
        entries.delete(key)
        entries.set(key, previous)
        return previous.result
      }

      const entry = {snapshot}
      entries.delete(key)
      entries.set(key, entry)
      if (entries.size > maxEntries) entries.delete(entries.keys().next().value)
      entry.result = (async () => {
        let reusable = false
        try {
          const result = await load()
          // These aggregates span multiple SQL queries. Never publish a result
          // calculated across two snapshots to subsequent requests.
          reusable = entries.get(key) === entry && await readSnapshot() === snapshot
            && Buffer.byteLength(JSON.stringify(result)) <= maxEntryBytes
          return result
        } finally {
          if (!reusable && entries.get(key) === entry) entries.delete(key)
        }
      })()
      return entry.result
    }
  }
}

export const startDashboardStatisticsRequest = createDashboardStatisticsCache()
