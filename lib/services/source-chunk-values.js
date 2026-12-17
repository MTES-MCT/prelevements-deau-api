import {prisma} from '../../db/prisma.js'
import {isNativeTemporal} from '../util/native-temporal.js'
import {classicFileChunkIds, isSpreadsheet, withNativeParameters} from './native-list-parameters.js'
import {loadChunkValueFacts} from './chunk-value-summaries.js'

function selectValueIds(sources, chunks, {includeLegacyValues, summary, readablePointIds, declaration}) {
  const legacyIds = includeLegacyValues
    ? [...new Set(chunks.filter(chunk => !isNativeTemporal(chunk.metadata)).map(chunk => chunk.id))]
    : []
  const classicIds = summary ? classicFileChunkIds(sources.map(source => ({source, declaration: source?.declaration})), {readablePointIds}) : []
  const singleIds = includeLegacyValues && !summary ? sources
    .filter(source => isSpreadsheet(source, declaration ?? source?.declaration))
    .flatMap(source => (source.chunks ?? []).filter(c => isNativeTemporal(c.metadata) && c.calculationStrategy !== 'METER').map(c => c.id)) : []
  return {legacyIds, classicIds, singleIds}
}

// Load only after source/chunk permissions have been applied. A nested Prisma
// relation count can aggregate the entire ChunkValue table before joining chunks.
export async function loadSourceChunkValues(sources, options = {}) {
  const {client = prisma, includeLegacyValues = false, summary = false, readablePointIds} = options
  const chunks = sources.filter(Boolean).flatMap(source => source.chunks ?? [])
  const chunkIds = [...new Set(chunks.map(chunk => chunk.id))]
  if (chunkIds.length === 0) return sources

  const {legacyIds, classicIds, singleIds} = selectValueIds(sources, chunks, options)
  const [{counts, fileMetrics, singleMeasurements}, values] = await Promise.all([
    loadChunkValueFacts(chunkIds, {client, classicIds, singleIds}),
    legacyIds.length > 0
      ? client.chunkValue.findMany({where: {chunkId: {in: legacyIds}}, orderBy: {periodEnd: 'asc'}})
      : []
  ])
  const valuesByChunk = new Map()
  for (const value of values) {
    const group = valuesByChunk.get(value.chunkId) ?? []
    group.push(value)
    valuesByChunk.set(value.chunkId, group)
  }
  for (const chunk of chunks) {
    chunk._count = {...chunk._count, chunkValues: counts.get(chunk.id) ?? 0}
    if (singleMeasurements.has(chunk.id)) chunk.singleMeasurement = singleMeasurements.get(chunk.id)
    if (includeLegacyValues) chunk.chunkValues = valuesByChunk.get(chunk.id) ?? []
  }
  if (summary) {
    for (const source of sources) {
      const visible = withNativeParameters(source, source?.declaration, {fileMetrics, readablePointIds})
      if (visible?.nativeParameters) source.nativeParameters = visible.nativeParameters
    }
  }
  return sources
}
