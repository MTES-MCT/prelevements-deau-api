import {Prisma} from '@prisma/client'
import {LEGACY_METRIC_TYPE_CODES, METRIC_TYPE_CODES} from '../constants/metric-type-codes.js'

export const VOLUME_METRIC_TYPE_CODES = [
  METRIC_TYPE_CODES.VOLUME, LEGACY_METRIC_TYPE_CODES.VOLUME_PRELEVE, LEGACY_METRIC_TYPE_CODES.VOLUME_REJETE
]
export const DASHBOARD_SOURCE_TYPES = Object.freeze(['DECLARATION', 'API'])
export const DASHBOARD_SOURCE_STATUS = 'COMPLETED'
export const IS_COMPLETED_DASHBOARD_SOURCE_SQL = Prisma.sql`
  s.type IN (${Prisma.join(DASHBOARD_SOURCE_TYPES.map(type => Prisma.sql`${type}::"SourceType"`))})
  AND s.status = ${DASHBOARD_SOURCE_STATUS}::"SourceStatus"
`
export const COMPLETED_DASHBOARD_SOURCE_SQL = Prisma.sql`AND ${IS_COMPLETED_DASHBOARD_SOURCE_SQL}`
export const VOLUME_FLOW_TYPE_SQL = Prisma.sql`
  COALESCE(c."flowType"::text, p."flowType"::text, CASE
    WHEN v."metricTypeCode" = ${LEGACY_METRIC_TYPE_CODES.VOLUME_REJETE} THEN 'REJET'
    WHEN v."metricTypeCode" = ${LEGACY_METRIC_TYPE_CODES.VOLUME_PRELEVE} THEN 'PRELEVEMENT' END)
`

export function getZoneIdsSql(zoneIds) {
  return Prisma.join(zoneIds.map(zoneId => Prisma.sql`${zoneId}::uuid`))
}
