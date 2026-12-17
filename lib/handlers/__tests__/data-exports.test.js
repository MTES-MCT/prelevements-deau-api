import test from 'ava'

import {validateCreateDataExportPayload} from '../data-exports.js'
import {getCurrentAgencyCampaignYear} from '../../util/agency-campaign-year.js'

const FIRST_ZONE_ID = '123e4567-e89b-42d3-a456-426614174000'
const SECOND_ZONE_ID = '123e4567-e89b-42d3-a456-426614174001'

test('les filtres de suivi acceptent les sélections multiples et rejettent les critères non reconnus', t => {
  const criteria = {pointIds: [FIRST_ZONE_ID], preleveurIds: [SECOND_ZONE_ID], metricTypeCodes: ['volume', 'débit']}
  t.like(validateCreateDataExportPayload({...validPayload(), ...criteria}), criteria)
  for (const invalid of [{pointIds: ['invalide']}, {preleveurIds: [1]}, {metricTypeCodes: ['?']}]) {
    t.is(t.throws(() => validateCreateDataExportPayload({...validPayload(), ...invalid})).status, 400)
  }
})

function validPayload() {
  return {
    startDate: '2026-01-01',
    endDate: '2026-01-31'
  }
}

test('validateCreateDataExportPayload accepte et normalise les zones SANDRE', t => {
  const value = validateCreateDataExportPayload({
    ...validPayload(),
    sandreZoneIds: [FIRST_ZONE_ID.toUpperCase(), SECOND_ZONE_ID],
    sandreZones: [{id: FIRST_ZONE_ID, name: 'Snapshot injecté'}]
  })

  t.deepEqual(value.sandreZoneIds, [FIRST_ZONE_ID, SECOND_ZONE_ID])
  t.false(Object.hasOwn(value, 'sandreZones'))
})

test('validateCreateDataExportPayload refuse les doublons de zones SANDRE', t => {
  const error = t.throws(() => validateCreateDataExportPayload({
    ...validPayload(),
    sandreZoneIds: [FIRST_ZONE_ID, FIRST_ZONE_ID.toUpperCase()]
  }))

  t.is(error.status, 400)
  t.regex(error.message, /duplicate value/)
})

test('les index de compteurs sont une option explicite compatible avec les anciens exports', t => {
  t.false(validateCreateDataExportPayload(validPayload()).includeMeterReadings)
  t.true(validateCreateDataExportPayload({...validPayload(), includeMeterReadings: true}).includeMeterReadings)
  t.throws(() => validateCreateDataExportPayload({...validPayload(), includeMeterReadings: 'all'}))
})

test('le millésime Agence débute à minuit le 1er novembre à Paris', t => {
  t.is(getCurrentAgencyCampaignYear(new Date('2025-10-31T22:59:59Z')), 2025)
  t.is(getCurrentAgencyCampaignYear(new Date('2025-10-31T23:00:00Z')), 2026)
})

test('le format Agence accepte une campagne actuelle ou passée et ne mélange pas les filtres', t => {
  const valid = {kind: 'agence-eau', year: 2020, zoneIds: [FIRST_ZONE_ID]}
  t.deepEqual(validateCreateDataExportPayload(valid), valid)
  for (const onlyWithAgencyPointId of [true, false]) {
    const payload = {...valid, onlyWithAgencyPointId}
    t.deepEqual(validateCreateDataExportPayload(payload), payload)
  }
  t.deepEqual(validateCreateDataExportPayload({kind: 'agence-eau', year: 2020}).zoneIds, [])
  for (const payload of [
    {...valid, year: null}, {...valid, year: 2021.5}, {...valid, year: getCurrentAgencyCampaignYear() + 1},
    {...valid, zoneIds: ['absent']}, {...valid, includeMeterReadings: true}, {...valid, startDate: '2000-01-01'},
    {...validPayload(), kind: 'inconnu'}, {...valid, onlyWithAgencyPointId: 'true'}
  ]) t.is(t.throws(() => validateCreateDataExportPayload(payload)).status, 400)
})
