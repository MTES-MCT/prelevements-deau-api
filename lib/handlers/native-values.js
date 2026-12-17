import createHttpError from 'http-errors'
import Joi from 'joi'
import {Prisma} from '@prisma/client'
import {prisma} from '../../db/prisma.js'
import {getSourceForAdmin, getSourceForInstructor} from '../services/instructor-sources.js'
import {getPermissionZoneIdsForUser} from '../services/zone-permissions.js'
import {loadChunkValueCounts} from '../services/chunk-value-summaries.js'
import {canReadDeclarationWhere, getReadableDeclarantUserIdsForDeclarant} from './declarations.js'

export async function sourceForReader(sourceId, user) {
  if (user.role === 'ADMIN') return getSourceForAdmin(sourceId, {accessOnly: true})
  if (user.role === 'INSTRUCTOR') {
    const readZoneIds = await getPermissionZoneIdsForUser(user, 'declaration.detail.read')
    return getSourceForInstructor(sourceId, {readZoneIds}, {accessOnly: true})
  }
  if (user.role !== 'DECLARANT') throw createHttpError(403, 'Accès non autorisé.')
  const readableIds = await getReadableDeclarantUserIdsForDeclarant(user)
  return prisma.source.findFirst({where: {id: sourceId, declaration: canReadDeclarationWhere(user.id, readableIds)},
    select: {id: true, chunks: {select: {id: true}}}})
}

const MAX_CHART_REMARKS = 100

// One bounded preview per authorised series. Never add, average or round a reading.
// First, last and both extremes survive each partition even for sub-minute series.
export async function nativeChartRows(chunkId, client = prisma) {
  return client.$queryRaw(Prisma.sql`
    WITH ordered AS (
      SELECT id, "periodStart", "periodEnd", value, note,
        lag(note) OVER timeline AS previous_note,
        ntile(300) OVER timeline AS bucket,
        count(*) OVER () AS total,
        lag("periodStart") OVER timeline AS previous,
        CASE frequency
          WHEN '1 second' THEN interval '1 second'
          WHEN '1 minute' THEN interval '1 minute'
          WHEN '15 minutes' THEN interval '15 minutes'
          WHEN '1 hour' THEN interval '1 hour'
          WHEN '1 day' THEN interval '1 day'
          WHEN '1 month' THEN interval '1 month'
        END AS step
      FROM (
        SELECT id, "periodStart", "periodEnd", value, frequency, NULLIF(btrim(remark, E' \t\n\r'), '') AS note
        FROM "ChunkValue" WHERE "chunkId" = ${chunkId}::uuid
      ) readings
      WINDOW timeline AS (ORDER BY "periodStart", id)
    ), boundaries AS (
      SELECT id, "periodStart", "periodEnd", value, bucket, total,
        "periodStart" > previous + step AS gap, note IS NOT NULL AS commented,
        CASE WHEN note IS DISTINCT FROM previous_note OR "periodStart" > previous + step THEN note END AS marker
      FROM ordered
    ), ranked AS (
      SELECT id, "periodStart", "periodEnd", value, total, commented, marker,
        count(marker) OVER timeline AS run,
        count(*) FILTER (WHERE gap) OVER timeline AS segment,
        row_number() OVER (PARTITION BY bucket ORDER BY "periodStart", id) AS position,
        count(*) OVER (PARTITION BY bucket) AS size,
        row_number() OVER (PARTITION BY bucket ORDER BY value, id) AS rank
      FROM boundaries
      WINDOW timeline AS (ORDER BY "periodStart", id)
    ), candidates AS (
      SELECT id, "periodStart", "periodEnd", value, segment::int, total::int, run::int, marker,
        run <= ${MAX_CHART_REMARKS} AND commented AS annotated,
        total <= 1200 OR position IN (1, size) OR rank IN (1, size) AS sampled
      FROM ranked
    ), grouped AS (
      -- Keep the original samples and count all readings of each retained remark before collapsing it.
      SELECT id, "periodStart", "periodEnd", value, segment, total, run, sampled,
        CASE WHEN annotated THEN marker END AS remark,
        max("periodStart") FILTER (WHERE annotated) OVER notes AS "remarkEnd",
        (count(*) FILTER (WHERE annotated) OVER notes)::int AS "remarkCount"
      FROM candidates WHERE sampled OR annotated
      WINDOW notes AS (PARTITION BY run)
    )
    SELECT "periodStart", "periodEnd", value, segment, total, run, remark,
      CASE WHEN remark IS NOT NULL THEN "remarkEnd" END AS "remarkEnd",
      CASE WHEN remark IS NOT NULL THEN "remarkCount" END AS "remarkCount"
    FROM grouped WHERE sampled OR remark IS NOT NULL
    ORDER BY "periodStart", id
  `)
}

function chartResponse(rows) {
  // The final sample is always retained and carries the total number of remark groups.
  const omittedRemarks = (rows.at(-1)?.run ?? 0) - MAX_CHART_REMARKS
  const data = rows.map(({periodStart, periodEnd, value, segment, remark, remarkCount, remarkEnd}) => ({
    periodStart, periodEnd, value, segment,
    ...(remark && {remark}),
    ...(remarkCount > 1 && {remarkEnd, remarkCount})
  }))
  return {total: rows[0]?.total ?? 0, data, ...(omittedRemarks > 0 && {omittedRemarks})}
}

export async function nativeValuesHandler(req, res, next) {
  try {
    const {error} = Joi.object({sourceId: Joi.string().uuid().required(), chunkId: Joi.string().uuid().required()}).validate(req.params)
    if (error) throw createHttpError(400, 'Identifiant invalide.')
    if (req.query.cursor !== undefined && Joi.string().uuid().validate(req.query.cursor).error) throw createHttpError(400, 'Curseur invalide.')
    const source = await sourceForReader(req.params.sourceId, req.user)
    if (!source?.chunks.some(c => c.id === req.params.chunkId)) throw createHttpError(404, 'Série introuvable.')
    if (req.query.view === 'chart') {
      const rows = await nativeChartRows(req.params.chunkId)
      return res.json({success: true, data: chartResponse(rows)})
    }
    const limit = Math.min(200, Number(req.query.limit ?? 50))
    if (!Number.isInteger(limit) || limit < 1) throw createHttpError(400, 'Pagination invalide.')
    const chunkId = req.params.chunkId
    const cursor = req.query.cursor ? await prisma.chunkValue.findFirst({
      where: {chunkId, id: String(req.query.cursor)}, select: {id: true, periodStart: true}
    }) : null
    if (req.query.cursor && !cursor) throw createHttpError(400, 'Curseur invalide.')
    const [data, counts] = await Promise.all([
      prisma.$queryRaw(Prisma.sql`
        SELECT cv.* FROM "ChunkValue" cv
        WHERE cv."chunkId" = ${chunkId}::uuid
        ${cursor ? Prisma.sql`AND (cv."periodStart", cv.id) > (${cursor.periodStart}::timestamp, ${cursor.id}::uuid)` : Prisma.empty}
        ORDER BY cv."periodStart", cv.id
        LIMIT ${limit + 1}
      `),
      loadChunkValueCounts([chunkId], {client: prisma})
    ])
    const more = data.length > limit
    if (more) data.pop()
    res.json({success: true, data: {data, total: counts.get(chunkId) ?? 0, nextCursor: more ? data.at(-1).id : null}})
  } catch (error) { next(error) }
}
