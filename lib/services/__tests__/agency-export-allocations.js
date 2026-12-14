import test from 'ava'
import {getCampaignAllocation} from '../agency-export-allocations.js'

const dates = {start: '2025-11-01', end: '2026-10-31'}
const start = '2025-11-01T00:00:00+01:00'
const handover = '2026-01-01T12:15:00+01:00'
const snapshot = [{key: 'A', percentage: '50', inScope: true}, {key: 'B', percentage: '50', inScope: true}]
const noReadings = {startCovered: false, endCovered: false}
const fullCampaign = {countingCodes: [], debtorNumber: 'R', percentage: 100, startDate: dates.start, endDate: dates.end, validityEndDate: null}
function part(key, changes = {}) {
  return {ownerId: 'owner', debtorNumber: 'R', share: {
    id: key, key, percent: '50', from: start, until: null, snapshot, ...changes
  }}
}

test('deux affectations du même préleveur forment une clé annuelle unique', t => {
  const first = part('A', {until: handover})
  const second = part('A', {id: 'A2', from: handover})
  const rows = [first, second, first, part('B'), {ownerId: 'owner', share: null}]
  t.deepEqual(getCampaignAllocation(rows, dates), {
    ...noReadings, exclusive: true, allocations: [fullCampaign]
  })
})

test('des pourcentages à quatre décimales donnent exactement le total du bénéficiaire', t => {
  const fractions = [{key: 'A', percentage: '32.2401', inScope: true}, {key: 'B', percentage: '67.7599', inScope: true}]
  const rows = fractions.map(entry => part(entry.key, {percent: entry.percentage, snapshot: fractions}))
  t.deepEqual(getCampaignAllocation(rows, dates), {
    ...noReadings, exclusive: true, allocations: [fullCampaign]
  })
})

test('une lacune d’une milliseconde le dernier jour empêche de conclure à une affectation annuelle', t => {
  const {exclusive, allocations} = getCampaignAllocation([
    part('A', {until: '2026-10-31T23:59:59.999+01:00'}), part('B')
  ], dates)
  t.false(exclusive)
  t.deepEqual(allocations, [{...fullCampaign, validityEndDate: dates.end}, {...fullCampaign, percentage: 50, startDate: dates.end}])
})

test('la couverture se vérifie à l’instant du relevé, fin exclue, sans reprendre les codes de la campagne suivante', t => {
  const until = '2026-11-01T00:00:00+01:00'
  const first = {...part('A', {percent: '100', snapshot: null, until: handover}), countingCodes: ['01']}
  const next = {...part('B', {percent: '60', snapshot: null, from: handover, until}), countingCodes: ['02']}
  const future = {...part('C', {percent: '60', snapshot: null, from: until}), countingCodes: ['03']}
  const result = getCampaignAllocation([first, next, future], dates, {
    startObservedAt: new Date(start), endObservedAt: new Date(handover)
  })
  t.true(result.startCovered)
  t.false(result.endCovered)
  t.deepEqual(result.allocations.map(row => row.countingCodes), [['01'], ['02']])
})

test('les versions simultanées d’une même affectation et les totaux supérieurs à 100 % sont écartés', t => {
  for (const rows of [[part('A'), part('A', {id: 'other-version'})], [part('A'), part('B', {percent: '60'})]]) {
    t.deepEqual(getCampaignAllocation(rows, dates), {...noReadings, exclusive: false, allocations: []})
  }
})

test('deux parts dont les configurations validées se contredisent restent indéterminées', t => {
  const incompatible = [{key: 'A', percentage: '50', inScope: true}, {key: 'C', percentage: '50', inScope: true}]
  t.deepEqual(getCampaignAllocation([part('A', {snapshot: incompatible}), part('B')], dates),
    {...noReadings, exclusive: false, allocations: []})
})

test('les parts de différents préleveurs ou un bénéficiaire hors périmètre ne donnent pas un statut individuel', t => {
  const result = getCampaignAllocation([part('A'), {...part('B'), ownerId: 'other', debtorNumber: 'S'}], dates)
  t.false(result.exclusive)
  t.deepEqual(result.allocations, [{...fullCampaign, percentage: 50}, {...fullCampaign, debtorNumber: 'S', percentage: 50}])
  const extra = [{key: 'A', percentage: '100', inScope: true}, {key: 'outside', percentage: '0', inScope: false}]
  t.false(getCampaignAllocation([part('A', {percent: '100', snapshot: extra})], dates).exclusive)
})

test('les dates incluses suivent les jours de Paris et les fractions conservent leurs quatre décimales', t => {
  const rows = [
    part('A', {percent: '57.1401', from: '2025-12-31T23:15:00Z', until: '2026-03-29T22:00:00Z'}),
    part('A', {id: 'A2', percent: '42.8599', from: '2026-03-29T22:00:00Z', until: '2026-04-15T10:00:00Z'})
  ]
  t.deepEqual(getCampaignAllocation(rows, dates).allocations, [
    {countingCodes: [], debtorNumber: 'R', percentage: 57.1401, startDate: '2026-01-01', endDate: '2026-03-29', validityEndDate: '2026-03-29'},
    {countingCodes: [], debtorNumber: 'R', percentage: 42.8599, startDate: '2026-03-30', endDate: '2026-04-15', validityEndDate: '2026-04-15'}
  ])
})

test('la clôture de campagne, une fin réelle à la clôture et une reconduction sont distinguées', t => {
  const closing = '2026-11-01T00:00:00+01:00'
  const first = part('A', {percent: '100', snapshot: null, until: closing})
  const renewal = part('A', {id: 'A2', percent: '100', snapshot: null, from: closing})
  t.deepEqual(getCampaignAllocation([first], dates).allocations, [{...fullCampaign, validityEndDate: dates.end}])
  t.deepEqual(getCampaignAllocation([first, renewal], dates), {...noReadings, exclusive: true, allocations: [fullCampaign]})
  renewal.share.until = '2027-01-01T00:00:00+01:00'
  t.deepEqual(getCampaignAllocation([first, renewal], dates).allocations, [{...fullCampaign, validityEndDate: '2026-12-31'}])
})

test('une configuration future contradictoire ne donne pas une échéance certaine', t => {
  const first = part('A', {percent: '100', snapshot: null})
  const overlapping = part('A', {id: 'A2', percent: '100', snapshot: null, from: '2026-11-15T00:00:00Z'})
  t.deepEqual(getCampaignAllocation([first, overlapping], dates), {...noReadings, exclusive: true, allocations: [fullCampaign]})
})
