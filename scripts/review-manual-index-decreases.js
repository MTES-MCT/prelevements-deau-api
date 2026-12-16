import process from 'node:process'
import {Prisma} from '@prisma/client'
import {prisma} from '../db/prisma.js'
import {manualQuickChunkSql} from '../lib/services/quick-declaration-series.js'
import {INDEX_METRIC_TYPE_CODES, inspectHistoricalIndexDecreases} from '../lib/services/volumes-from-index.js'

async function main() {
  const args = process.argv.slice(2)
  if (args.some(arg => arg !== '--apply')) throw new Error('Usage : node scripts/review-manual-index-decreases.js [--apply]')
  const apply = args.includes('--apply')
  const points = await prisma.$queryRaw`SELECT DISTINCT c."pointPrelevementId" AS id
    FROM "Chunk" c JOIN "Source" s ON s.id = c."sourceId"
    WHERE c."pointPrelevementId" IS NOT NULL AND ${manualQuickChunkSql} AND c."calculationStrategy" = 'GENERIC'
      AND c."autoCalculateVolumes" AND c."instructionStatus" <> 'REJECTED' AND s.status = 'COMPLETED'
      AND EXISTS (SELECT 1 FROM "ChunkValue" v WHERE v."chunkId" = c.id AND v."valueKind" = 'DECLARED'
        AND v."metricTypeCode" IN (${Prisma.join(INDEX_METRIC_TYPE_CODES)})) ORDER BY id`
  let count = 0
  let affected = 0
  let volume = new Prisma.Decimal(0)
  for (const point of points) {
    const result = await prisma.$transaction(tx => inspectHistoricalIndexDecreases(tx, point.id, {apply}), {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 60_000
    })
    if (result.count) affected++
    count += result.count
    volume = volume.plus(result.volume)
  }
  console.log(JSON.stringify({mode: apply ? 'apply' : 'simulation', pointsExamined: points.length,
    pointsAffected: affected, intervals: count, volumeCubicMeters: volume.toString()}))
}

try {
  await main()
} finally {
  await prisma.$disconnect()
  await globalThis.pgPool?.end()
}
