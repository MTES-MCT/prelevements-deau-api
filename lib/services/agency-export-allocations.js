import {collectorDate} from './collector-calendar.js'
import {meterBusinessDateBoundary} from './meter-core.js'

// Percentages in MeterAllocationVersion have four decimal places.
const scale = 10_000
const fullShare = 100 * scale

function confirmedTogether(parts) {
  // Two independently validated configurations can disagree. Combine portions
  // for a beneficiary only when every snapshot confirms all the component keys.
  return parts.length === 1 || parts.every(({share}) => Array.isArray(share.snapshot)
    && parts.every(part => share.snapshot.some(entry => entry?.inScope === true && entry.key === part.share.key
      && entry.percentage != null && Number(entry.percentage) === Number(part.share.percent))))
}

function addOwnerPeriod(periods, ownerId, group, from, until) {
  const {debtorNumber} = group[0]
  if (!debtorNumber || group.some(part => part.debtorNumber !== debtorNumber)) return
  const percent = group.reduce((sum, part) => sum + part.percent, 0) / scale
  if (!periods.has(ownerId)) periods.set(ownerId, [])
  const ownerPeriods = periods.get(ownerId)
  const previous = ownerPeriods.at(-1)
  const countingCodes = group.flatMap(part => part.countingCodes)
  if (previous?.until === from && previous.debtorNumber === debtorNumber && previous.percent === percent) {
    previous.until = until
    for (const code of countingCodes) previous.countingCodes.add(code)
  } else {
    ownerPeriods.push({debtorNumber, percent, from, until, countingCodes: new Set(countingCodes)})
  }
}

function markUnconfirmedEnd(ownerPeriods, from) {
  const previous = ownerPeriods?.at(-1)
  if (previous?.until === from) previous.unconfirmedEnd = true
}

function recordInterval(periods, active, from, until) {
  const total = active.reduce((sum, part) => sum + part.percent, 0)
  if (new Set(active.map(part => part.share.key)).size !== active.length
    || active.some(part => part.percent < 0) || total > fullShare) {
    // A conflicting configuration cannot establish when the previous key expired.
    for (const ownerPeriods of periods.values()) markUnconfirmedEnd(ownerPeriods, from)
    return false
  }
  let exclusive = total === fullShare && active.every(({share}) => {
    if (share.snapshot == null) return active.length === 1
    return Array.isArray(share.snapshot) && share.snapshot.length === active.length
      && share.snapshot.every(entry => entry?.inScope === true && entry.percentage != null
        && active.some(part => part.share.key === entry.key && Number(entry.percentage) === Number(part.share.percent)))
  })
  for (const [ownerId, group] of Map.groupBy(active, part => part.ownerId)) {
    if (confirmedTogether(group)) addOwnerPeriod(periods, ownerId, group, from, until)
    else {
      exclusive = false
      markUnconfirmedEnd(periods.get(ownerId), from)
    }
  }
  return exclusive
}

export function getCampaignAllocation(rows, dates, readings = {}) {
  const start = meterBusinessDateBoundary(dates.start).getTime()
  const end = meterBusinessDateBoundary(dates.end, true).getTime()
  const versions = new Map()
  const boundaries = new Set([start, end])
  for (const {share, ownerId, debtorNumber, countingCodes = []} of rows) {
    if (!share || versions.has(share.id)) continue
    const from = Math.max(start, Date.parse(share.from))
    const until = share.until ? Date.parse(share.until) : Infinity
    if (from >= until) continue
    versions.set(share.id, {share, ownerId, debtorNumber, from, until, countingCodes: from < end ? countingCodes : [],
      percent: Math.round(Number(share.percent) * scale)})
    boundaries.add(from)
    boundaries.add(until)
  }

  const parts = [...versions.values()]
  const times = [...boundaries].sort((a, b) => a - b)
  const periods = new Map()
  let startCovered = false
  let endCovered = false
  let exclusive = new Set(parts.filter(part => part.from < end).map(part => part.ownerId)).size === 1
  for (const [index, until] of times.entries()) {
    if (index === 0) continue
    const from = times[index - 1]
    const active = parts.filter(part => part.from <= from && from < part.until)
    const covered = recordInterval(periods, active, from, until)
    if (from < end && !covered) exclusive = false
    // At a transfer the reading belongs to the new allocation, never to both.
    if (covered && from < end) {
      if (readings.startObservedAt >= from && readings.startObservedAt < until) startCovered = true
      if (readings.endObservedAt >= from && readings.endObservedAt < until) endCovered = true
    }
  }

  const allocations = [...periods.values()].flat().filter(period => period.from < end)
    .sort((a, b) => a.from - b.from || a.debtorNumber.localeCompare(b.debtorNumber))
    .map(period => ({
      debtorNumber: period.debtorNumber, percentage: period.percent, countingCodes: [...period.countingCodes],
      startDate: collectorDate(period.from), endDate: collectorDate(Math.min(end, period.until) - 1),
      validityEndDate: Number.isFinite(period.until) && !period.unconfirmedEnd ? collectorDate(period.until - 1) : null
    }))
  return {exclusive, allocations, startCovered, endCovered}
}
