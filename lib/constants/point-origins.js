import labels from './point-origins.json' with {type: 'json'}

export const POINT_ORIGIN_LABELS = Object.freeze(labels)
export const UNKNOWN_POINT_ORIGIN = 'NON_RENSEIGNEE'
export const UNKNOWN_POINT_ORIGIN_LABEL = 'Origine non renseignée'

function normalizeOrigin(value) {
  return String(value).trim().normalize('NFD').replaceAll(/\p{M}/gu, '').toLowerCase().replaceAll(/[^a-z0-9]+/g, ' ').trim()
}

const originsByText = new Map(Object.entries(POINT_ORIGIN_LABELS).flatMap(([code, label]) => [
  [normalizeOrigin(code), code], [normalizeOrigin(label), code]
]))

// Accept a national code or its printed label. Historical generic origins keep their original meaning.
export function parsePointOrigin(value) {
  return originsByText.get(normalizeOrigin(value))
}
