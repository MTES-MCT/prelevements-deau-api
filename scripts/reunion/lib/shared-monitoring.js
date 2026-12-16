// Only supplement the workbook from the DN row belonging to this exact file.
// The primary point and the measurement identity always come from the workbook.
export function sharedMonitoringLabels({series, legacy, storageKey, pointNames}) {
  const labels = [...(series.metadata?.associatedPoints ?? [])]
  const reference = /^reunion:DEP-974:point:(\d+)$/.exec(series.pointPrelevement ?? '')
  if (!reference || !storageKey || !Array.isArray(legacy?.donneesPrelevements)) return labels
  const rows = legacy.donneesPrelevements.filter(row => row?.fichier?.storageKey?.normalize('NFC') === storageKey.normalize('NFC'))
  if (rows.length !== 1 || !Array.isArray(rows[0].pointsPrelevements)) return labels
  const ids = new Set(rows[0].pointsPrelevements.map(String))
  if (!ids.delete(reference[1])) return labels
  for (const label of labels) {
    const code = /^(\d+)(?:\s*[-|]|\s|$)/.exec(label)?.[1]
    if (code) ids.delete(String(Number(code)))
  }
  for (const id of ids) {
    if (!/^[1-9]\d*$/.test(id)) continue
    const name = pointNames.get(id)
    labels.push(name ? `${id} | ${name}` : id)
  }
  return labels
}
