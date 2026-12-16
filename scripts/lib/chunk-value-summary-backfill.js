const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

async function transaction(client, apply, run) {
  await client.query(apply ? 'BEGIN' : 'BEGIN READ ONLY')
  try {
    await client.query("SET LOCAL lock_timeout = '3s'")
    await client.query("SET LOCAL statement_timeout = '30s'")
    const result = await run()
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  }
}

const missing = 's."chunkId" IS NULL OR NOT s.valid OR s."formatVersion" <> 1'
// Preserve all native chunks, even short ones at either end of a series.
// Older non-native summaries only warrant a second scan for dense chunks.
// Use the actual UTC bucket boundaries, not the chunk's declared date range.
const dailyMissing = `(${missing} OR (
  NOT s."dailyChecked" AND s.daily IS NULL AND chunk_daily_candidate(c.metadata, s.groups)
  AND (c.metadata->>'nativeTemporal' = 'true' OR s."valueCount" > 1 + CASE
    WHEN s.groups #>> '{0,metricTypeCode}' LIKE 'volume%'
      THEN (s.groups #>> '{0,maxPeriodStart}')::date - (s.groups #>> '{0,minPeriodStart}')::date
    ELSE (s.groups #>> '{0,maxPeriodEnd}')::date - (s.groups #>> '{0,minPeriodEnd}')::date END)
))`

async function inventory(client, {scope, pending}) {
  return transaction(client, false, async () => {
    const {rows: [row]} = await client.query(`
      SELECT count(*)::integer AS total,
        count(*) FILTER (WHERE ${pending})::integer AS remaining
      FROM "Chunk" c LEFT JOIN "ChunkValueSummary" s ON s."chunkId" = c.id WHERE ${scope}
    `)
    return row
  })
}

// The caller owns connection identity/TLS attestation. Only derived summaries
// are written, in bounded transactions; a replay skips valid summaries.
export async function backfillChunkValueSummaries(client, {
  apply = false, dailyOnly = false, batchSize = 25, maxBatches = 1000, after = null, onProgress = () => {}
} = {}) {
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100
    || !Number.isInteger(maxBatches) || maxBatches < 1 || maxBatches > 10000
    || (after !== null && !UUID.test(after))) {
    throw new Error('Paramètres de reprise invalides.')
  }
  const {scope, pending} = dailyOnly
    ? {scope: 'c."calculationStrategy" = \'GENERIC\'', pending: dailyMissing}
    : {scope: 'TRUE', pending: missing}
  const before = await inventory(client, {scope, pending})
  const report = {apply, dailyOnly, before, batches: 0, refreshed: 0, cursor: after}
  if (!apply) return {...report, after: before, complete: before.remaining === 0}

  for (let index = 0; index < maxBatches; index++) {
    const batch = await transaction(client, true, async () => {
      const {rows} = await client.query(`
        SELECT c.id FROM "Chunk" c
        LEFT JOIN "ChunkValueSummary" s ON s."chunkId" = c.id
        WHERE ($1::uuid IS NULL OR c.id > $1::uuid)
          AND ${scope} AND (${pending})
        ORDER BY c.id LIMIT $2
      `, [report.cursor, batchSize])
      if (!rows.length) return null
      const {rows: [result]} = await client.query(
        'SELECT refresh_chunk_value_summaries($1::uuid[]) AS refreshed', [rows.map(row => row.id)]
      )
      return {refreshed: result.refreshed, cursor: rows.at(-1).id}
    })
    if (!batch) break
    report.batches++
    report.refreshed += batch.refreshed
    report.cursor = batch.cursor
    // Emit only committed progress, so this cursor is safe to resume after a
    // timeout. A final replay without a cursor catches concurrent invalidations.
    await onProgress({...report})
  }
  const afterInventory = await inventory(client, {scope, pending})
  return {...report, after: afterInventory, complete: afterInventory.remaining === 0}
}
