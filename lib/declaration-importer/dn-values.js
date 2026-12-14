/* eslint-disable no-await-in-loop -- Keep each partition in the parent transaction. */
import {Prisma} from '@prisma/client'

// Compare readings on PostgreSQL. Replaying a corrected file must not create
// a replacement audit and a new UUID for every unchanged row of a large series.
export async function syncDnReadings(tx, {old, chunk, values}) {
  await tx.$executeRaw`CREATE TEMP TABLE IF NOT EXISTS pe_dn_input (
    "metricTypeCode" text, unit text, frequency text, "periodStart" timestamp(3),
    "periodEnd" timestamp(3), value numeric(53,30), remark text, metadata jsonb,
    PRIMARY KEY ("periodStart","periodEnd")
  ) ON COMMIT DROP`
  await tx.$executeRaw`TRUNCATE pg_temp.pe_dn_input`
  for (let offset = 0; offset < values.length; offset += 5000) {
    const input = JSON.stringify(values.slice(offset, offset + 5000))
    await tx.$executeRaw`
      INSERT INTO pg_temp.pe_dn_input
      SELECT * FROM jsonb_to_recordset(${input}::jsonb) AS v(
        "metricTypeCode" text, unit text, frequency text, "periodStart" timestamp(3),
        "periodEnd" timestamp(3), value numeric(53,30), remark text, metadata jsonb
      )`
  }
  if (old) {
    const same = Prisma.sql`v."periodStart" = n."periodStart" AND v."periodEnd" = n."periodEnd"
      AND v.value = n.value AND v."metricTypeCode" = n."metricTypeCode" AND v.unit IS NOT DISTINCT FROM n.unit
      AND v.frequency = n.frequency AND v.remark IS NOT DISTINCT FROM n.remark
      AND v.metadata = n.metadata AND v."valueKind" = 'DECLARED'`
    await tx.$executeRaw`
      WITH removed AS (
        DELETE FROM "ChunkValue" v WHERE v."chunkId" = ${chunk.id}::uuid
          AND NOT EXISTS (SELECT 1 FROM pg_temp.pe_dn_input n WHERE ${same})
        RETURNING *
      )
      INSERT INTO "ChunkValueReplacement" (
        id, "replacedChunkValueId", "replacedChunkId", "replacedSourceId", "pointPrelevementId",
        "metricTypeCode", unit, frequency, "periodStart", "periodEnd", "valueKind", value, "conflictPolicy", metadata
      )
      SELECT gen_random_uuid(), id, "chunkId", ${chunk.sourceId}::uuid, ${old.pointPrelevementId}::uuid,
        "metricTypeCode", unit, frequency, "periodStart", "periodEnd", "valueKind", value, 'NATIVE_REIMPORT',
        jsonb_build_object('previousContentHash', ${old.contentHash}::text, 'remark', remark, 'provenance', metadata)
      FROM removed`
  }
  await tx.$executeRaw`
    INSERT INTO "ChunkValue" (id, "chunkId", "metricTypeCode", unit, frequency, "periodStart", "periodEnd",
      "valueKind", value, remark, metadata, "updatedAt")
    SELECT gen_random_uuid(), ${chunk.id}::uuid, "metricTypeCode", unit, frequency, "periodStart", "periodEnd",
      'DECLARED', value, remark, metadata, now() FROM pg_temp.pe_dn_input n
    WHERE NOT EXISTS (SELECT 1 FROM "ChunkValue" v WHERE v."chunkId" = ${chunk.id}::uuid
      AND v."periodStart" = n."periodStart" AND v."periodEnd" = n."periodEnd")`
  const count = await tx.chunkValue.count({where: {chunkId: chunk.id}})
  if (count !== values.length) throw new Error('Nombre de valeurs DN incohérent après reprise')
}
