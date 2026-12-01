import {Prisma} from '@prisma/client'
import {resourceIdSchema} from '../validation/resource-id.js'
import createHttpError from 'http-errors'
import {getPermissionZoneIdsForUser} from './zone-permissions.js'
import {DASHBOARD_POINT_ACTOR_PERMISSIONS} from './dashboard-point-actors.js'
import {OPERATIONAL_EXPLOITATION_STATUSES} from './exploitation-periods.js'

export function parseMissingPointFilters(query) {
  const {q = '', usageId = null, page = '1', pageSize = '25'} = query
  const scalar = value => typeof value === 'string' || typeof value === 'number'
  if (!scalar(page) || !scalar(pageSize) || typeof q !== 'string' || q.length > 200 || (usageId !== null && resourceIdSchema.required().validate(usageId).error)
    || !/^[1-9]\d{0,6}$/.test(String(page)) || !['25', '50', '100'].includes(String(pageSize))) {
    throw createHttpError(400, 'Recherche, usage ou pagination invalide.')
  }
  return {q: q.trim(), usageId, page: Number(page), pageSize: Number(pageSize)}
}

function hasZone(ids) {
  return ids.length ? Prisma.sql`EXISTS (SELECT 1 FROM "PointPrelevementZone" z
    WHERE z."pointPrelevementId" = p.id AND z."zoneId" = ANY(${ids}::uuid[]))` : Prisma.sql`false`
}

async function visibleFields(user, zones, client) {
  if (user.role !== 'INSTRUCTOR') return {detail: Prisma.sql`true`, codes: Prisma.sql`true`, names: Prisma.sql`true`}
  // All actor permissions must be granted in one active zone of this point.
  const allowed = permissions => zones.filter(z => permissions.every(code => z.permissions.includes(code))).map(z => z.id)
  return {
    detail: hasZone(await getPermissionZoneIdsForUser(user, 'pp.detail.read', {client})),
    codes: hasZone(allowed(['zone.dashboard.read', 'exploitation.list'])),
    names: hasZone(allowed(DASHBOARD_POINT_ACTOR_PERMISSIONS))
  }
}

function visibleExploitation(user) {
  if (user.role !== 'DECLARANT') return Prisma.empty
  const granted = user.declarant?.declarantRole === 'COLLECTEUR'
    ? Prisma.sql`EXISTS (SELECT 1 FROM "DeclarantCollecteurExploitation" grant_
        WHERE grant_."collecteurUserId" = ${user.id}::uuid AND grant_."exploitationId" = e.id)`
    : Prisma.sql`e."declarantUserId" = ${user.id}::uuid`
  return Prisma.sql`AND ${granted} AND e.status::text = ANY(${OPERATIONAL_EXPLOITATION_STATUSES}::text[])
    AND (e."startDate" IS NULL OR e."startDate" <= CURRENT_DATE)
    AND (e."endDate" IS NULL OR e."endDate" >= CURRENT_DATE)`
}

export async function readMissingPointPage(client, user, zones, ids, {q, usageId, page, pageSize}) {
  if (!ids.length) return {total: 0, page: 1, points: [], usageOptions: []}
  const fields = await visibleFields(user, zones, client)
  const term = Prisma.sql`lower(public.unaccent(${q}::text))`
  const search = q ? Prisma.sql`AND p.id IN (
    SELECT p.id FROM points p WHERE strpos(lower(public.unaccent(concat_ws(' ', p.name, p."usageName", p."communeName"))), ${term}) > 0
    UNION ALL SELECT f.pid FROM farms f WHERE strpos(lower(public.unaccent(concat_ws(' ', f.name, f.code))), ${term}) > 0)` : Prisma.empty
  const usage = usageId ? Prisma.sql`AND p.id IN (SELECT r.pid FROM roots r WHERE r.id = ${usageId}::uuid)` : Prisma.empty
  const [result] = await client.$queryRaw`
    WITH points AS MATERIALIZED (
      SELECT p.id, p.name, p."usageName", p."communeName", p."flowType", ${fields.detail} AS "canReadDetail",
        ${fields.codes} AS codes, ${fields.names} AS names FROM "PointPrelevement" p WHERE p.id = ANY(${ids}::uuid[])
    ), farms AS MATERIALIZED (
      SELECT e.id, p.id AS pid, e."usageId", e."declarantUserId" AS actor,
        CASE WHEN p.codes THEN NULLIF(trim(e."countingCode"), '') END AS code,
        CASE WHEN p.names THEN COALESCE(NULLIF(trim(d."socialReason"), ''),
          NULLIF(trim(concat_ws(' ', u."firstName", u."lastName")), '')) END AS name
      FROM points p JOIN "DeclarantPointPrelevement" e ON e."pointPrelevementId" = p.id
      JOIN "Declarant" d ON d."userId" = e."declarantUserId" AND d."declarantRole" = 'PRELEVEUR'
      JOIN "User" u ON u.id = d."userId" AND u."deletedAt" IS NULL WHERE true ${visibleExploitation(user)}
    ), roots AS MATERIALIZED (
      SELECT DISTINCT links.pid, root.id, root.code, root.label, root.color FROM (
        SELECT pid, "usageId" FROM farms UNION ALL
        SELECT f.pid, s."usageId" FROM farms f JOIN "DeclarantPointPrelevementSecondaryUsage" s ON s."exploitationId" = f.id
      ) links JOIN "SandreWaterUse" child ON child.id = links."usageId"
      JOIN "SandreWaterUse" root ON root.id = COALESCE(child."parentId", child.id) AND root."dashboardVisible"
    ), matched AS MATERIALIZED (
      SELECT p.id, p.name FROM points p WHERE true ${search} ${usage}
    ), meta AS (
      SELECT count(*)::int AS total,
        LEAST(${page}::int, GREATEST(1, ceil(count(*)::numeric / ${pageSize})::int)) AS page FROM matched
    ), selected AS MATERIALIZED (
      SELECT m.id FROM matched m ORDER BY m.name, m.id LIMIT ${pageSize}
      OFFSET (SELECT (meta.page - 1) * ${pageSize} FROM meta)
    ), labels AS (
      SELECT f.pid, f.name, CASE WHEN f.name IS NOT NULL THEN f.actor END AS actor,
        COALESCE(array_agg(DISTINCT f.code ORDER BY f.code) FILTER (WHERE f.code IS NOT NULL), '{}') AS codes
      FROM selected s JOIN farms f ON f.pid = s.id WHERE f.name IS NOT NULL OR f.code IS NOT NULL
      GROUP BY f.pid, f.name, CASE WHEN f.name IS NOT NULL THEN f.actor END
    ), actors AS (
      SELECT pid, jsonb_agg(jsonb_build_object('name', name, 'countingCodes', codes) ORDER BY name, actor) AS entries FROM labels GROUP BY pid
    ), uses AS (
      SELECT r.pid, jsonb_agg(jsonb_build_object('id', r.id, 'code', r.code, 'label', r.label, 'color', r.color) ORDER BY r.label, r.code) AS entries
      FROM selected s JOIN roots r ON r.pid = s.id GROUP BY r.pid
    )
    SELECT meta.total, meta.page,
      COALESCE((SELECT jsonb_agg(to_jsonb(o) ORDER BY o.label, o.code) FROM (SELECT DISTINCT id, code, label, color FROM roots) o), '[]') AS "usageOptions",
      COALESCE((SELECT jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name, 'communeName', p."communeName", 'flowType', p."flowType",
        'canReadDetail', p."canReadDetail", 'establishments', COALESCE(a.entries, '[]'::jsonb), 'usages', COALESCE(u.entries, '[]'::jsonb))
        ORDER BY p.name, p.id) FROM selected s JOIN points p ON p.id = s.id LEFT JOIN actors a ON a.pid = s.id LEFT JOIN uses u ON u.pid = s.id), '[]') AS points
    FROM meta`
  return result
}
