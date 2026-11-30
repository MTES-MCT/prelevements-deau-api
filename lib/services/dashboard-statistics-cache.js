import {Buffer} from 'node:buffer'

import {prisma} from '../../db/prisma.js'

async function readDatabaseSnapshot() {
  const [row] = await prisma.$queryRaw`SELECT pg_current_snapshot()::text AS snapshot`
  return row.snapshot
}

// Only shared territorial figures belong here. The handler checks zone access on
// every request and computes personal activity separately. Any database write that
// changes visibility causes a miss, including writes made outside the application.
export function createDashboardStatisticsCache({readSnapshot = readDatabaseSnapshot, maxEntries = 32, maxEntryBytes = 1024 * 1024, maxBytes = 8 * 1024 * 1024} = {}) {
  const entries = new Map()
  // Database rows become JS objects, so bound both the number of entries and
  // the serialized size of retained data (including detailed daily series).
  function trimToBudget() {
    let bytes = 0
    for (const entry of entries.values()) bytes += entry.bytes ?? 0
    for (const [key, entry] of entries) {
      if (bytes <= maxBytes) break
      entries.delete(key)
      bytes -= entry.bytes ?? 0
    }
  }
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
          if (entries.get(key) === entry && await readSnapshot() === snapshot) {
            entry.bytes = Buffer.byteLength(JSON.stringify(result))
            reusable = entry.bytes <= maxEntryBytes
            if (reusable) trimToBudget()
          }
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
