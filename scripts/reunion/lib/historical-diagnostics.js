// Some historical spreadsheets contain hundreds of thousands of invalid
// formula cells. Keep full details in the checked partition and present one
// message per check and sheet in the declaration, with its exact frequency.
export function historicalDiagnostics({version, errors}) {
  if (errors.length <= 100) return {version, errors}
  const groups = new Map()
  for (const {code, severity, sheet, message, row, column, cell} of errors) {
    const key = JSON.stringify([code, severity, sheet])
    const group = groups.get(key) ?? {code, severity, message, sheet, row, column, cell, count: 0}
    group.count += 1
    groups.set(key, group)
  }
  return {version, total: errors.length, historical: true, errors: [...groups.values()].map(group => ({
    ...group, message: group.count === 1 ? group.message : `${group.message} (${group.count} occurrences, première indiquée)`
  }))}
}
