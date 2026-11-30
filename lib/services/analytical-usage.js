import {Prisma} from '@prisma/client'

// Callers supply a query alias, never request data.
function chunkReference(alias) {
  if (!/^[a-z][a-z0-9_]*$/.test(alias)) throw new TypeError('Invalid chunk alias')
  return Prisma.raw(alias)
}

export function analyticalUsageId(alias) {
  const chunk = chunkReference(alias)
  return Prisma.sql`COALESCE(${chunk}."attributedUsageId", ${chunk}."usageId")`
}

export function includeAnalyticalUsage(alias) {
  return Prisma.sql`${chunkReference(alias)}."usageRole" IS DISTINCT FROM 'SECONDARY'::"ChunkUsageRole"`
}
