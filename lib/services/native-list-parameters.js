import {inferFlowTypeFromLegacyMetricTypeCode, normalizeMetricTypeCode} from '../constants/metric-type-codes.js'

export function isDetailedReunion(type) {
  return ['reunion_multi_param', 'reunion-multi-param'].includes(type)
}

export function isSpreadsheet(source, declaration) {
  return source?.type === 'DECLARATION' && declaration?.dataSourceType === 'SPREADSHEET'
    && !declaration.withdrawnAt && declaration.type !== 'quick-declaration' && !source.metadata?.manualQuickDeclaration
}

function visible(chunk, readablePointIds) {
  return chunk.instructionStatus !== 'REJECTED' && chunk.calculationStrategy !== 'METER'
    && (!readablePointIds || !chunk.pointPrelevementId || readablePointIds.has(chunk.pointPrelevementId))
}

// Native chunks always describe a single metric in their metadata. Only
// classic files need distinct declared metrics from the count query.
export function classicFileChunkIds(entries, {readablePointIds, rawChunksById} = {}) {
  const ids = []
  for (const {source, declaration} of entries) {
    if (!isSpreadsheet(source, declaration)) continue
    for (const chunk of source.chunks ?? []) {
      const raw = rawChunksById?.get(chunk.id) ?? chunk
      if (visible(chunk, readablePointIds) && !raw.metadata?.nativeTemporal) ids.push(chunk.id)
    }
  }
  return ids
}

function measurementUnit(parameter, metadata) {
  const unit = typeof metadata.unit === 'string' ? metadata.unit.trim() || null : null
  if (parameter !== 'turbidité' || (unit && unit.toLowerCase() !== 'autre')) return unit
  const symbol = typeof metadata.commentaire === 'string' ? metadata.commentaire.trim().toUpperCase() : null
  return ['NTU', 'FNU', 'NFU'].includes(symbol) ? symbol : unit
}

// A list reads classic file metrics in its existing count query. Details
// already have the values. Never mistake an inferred volume for an input.
function measuredParameters(chunk, fileMetrics) {
  if (chunk.metadata?.nativeTemporal) return [chunk.metadata]
  return fileMetrics?.get(chunk.id) ?? (chunk.chunkValues ?? []).filter(value => value.valueKind === 'DECLARED')
}

function addParameter(parameters, chunk, metric) {
  const code = chunk.metadata?.nativeTemporal ? metric.parameter : metric.metricTypeCode
  if (typeof code !== 'string' || !code.trim()) return
  const parameter = normalizeMetricTypeCode(code.trim())
  const flowType = chunk.flowType ?? chunk.pointPrelevement?.flowType ?? inferFlowTypeFromLegacyMetricTypeCode(code)
  const unit = measurementUnit(parameter, metric)
  parameters.set(JSON.stringify([parameter, flowType, unit]), {parameter, flowType, unit})
}

// Only iterate the authorised series even when the feed has stripped their
// metadata. In particular, never infer a measurement from a file header.
export function withNativeParameters(source, declaration, {rawChunksById, fileMetrics, readablePointIds} = {}) {
  if (!isSpreadsheet(source, declaration)) return source
  const parameters = new Map()
  for (const chunk of source.chunks ?? []) {
    if (!visible(chunk, readablePointIds) || !(chunk._count?.chunkValues > 0)) continue
    const raw = rawChunksById?.get(chunk.id) ?? chunk
    for (const metric of measuredParameters(raw, fileMetrics)) addParameter(parameters, raw, metric)
  }
  const nativeParameters = [...parameters.values()].sort((a, b) =>
    a.parameter.localeCompare(b.parameter, 'fr') || (a.flowType ?? '').localeCompare(b.flowType ?? '')
      || (a.unit ?? '').localeCompare(b.unit ?? ''))
  return {...source, nativeParameters}
}
