import {Prisma} from '@prisma/client'
import {isVolumeMetricTypeCode} from '../constants/metric-type-codes.js'
import {CHUNK_VALUE_SUMMARY_VERSION} from './chunk-value-summaries.js'

// Only the chunks already authorised for this detail. Use a single snapshot
// for the daily facts, the raw fallback and the two indexed endpoint lookups.
export async function nativeSeriesStats(client, chunks, declarationType) {
  if (!['reunion_multi_param', 'reunion-multi-param'].includes(declarationType)) return new Map()
  const ids = chunks.filter(({id, metadata}) => id && metadata?.nativeTemporal && metadata.parameter
    && !isVolumeMetricTypeCode(metadata.parameter) && metadata.parameter !== 'volume restitué').map(chunk => chunk.id)
  if (!ids.length) return new Map()

  const rows = await client.$queryRaw(Prisma.sql`
    WITH visible AS MATERIALIZED (
      SELECT c.id, s.daily->'days' AS days
      FROM "Chunk" c LEFT JOIN "ChunkValueSummary" s ON s."chunkId" = c.id
        AND s.valid AND s."formatVersion" = ${CHUNK_VALUE_SUMMARY_VERSION}
        AND s.daily->'version' = '1'::jsonb AND s.daily->'native' = 'true'::jsonb
        AND jsonb_typeof(s.daily->'days') = 'array'
      WHERE c.id IN (${Prisma.join(ids.map(id => Prisma.sql`${id}::uuid`))})
    ), stats AS (
      SELECT v.id, min(d.lo), max(d.hi), sum(d.total) / sum(d.n) AS avg
      FROM visible v CROSS JOIN LATERAL jsonb_to_recordset(v.days) AS d(n bigint, total numeric, lo numeric, hi numeric)
      GROUP BY v.id
      UNION ALL
      SELECT v.id, raw.min, raw.max, raw.avg
      FROM visible v CROSS JOIN LATERAL (
        SELECT min(value), max(value), avg(value) FROM "ChunkValue" WHERE "chunkId" = v.id
      ) raw WHERE v.days IS NULL AND raw.avg IS NOT NULL
    )
    SELECT s.id, s.min::float8, s.max::float8, s.avg::float8,
      (SELECT value::float8 FROM "ChunkValue" WHERE "chunkId" = s.id ORDER BY "periodStart", id LIMIT 1) AS first,
      (SELECT value::float8 FROM "ChunkValue" WHERE "chunkId" = s.id ORDER BY "periodStart" DESC, id DESC LIMIT 1) AS last
    FROM stats s
  `)
  return new Map(rows.map(({id, ...stats}) => [id, stats]))
}
