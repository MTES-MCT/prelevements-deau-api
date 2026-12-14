import test from 'ava'
import {reconcileAgencyReadings} from '../agency-export-readings.js'

test('les index sont déjà en m³ et un zéro déclaré reste un zéro', t => {
  const ordinary = reconcileAgencyReadings({opening: '1000', closing: '1500'})
  t.is(ordinary.volume, 500)
  t.is(reconcileAgencyReadings({opening: '0', closing: '0'}).volume, 0)
  t.is(reconcileAgencyReadings({opening: '1000'}).volume, null)
  t.is(reconcileAgencyReadings({opening: '1234567890123456.789', closing: '1234567890123457.789'}).startIndex, '1234567890123456.789')
})

test('les bornes conflictuelles, remplacements et baisses ne donnent pas de volume', t => {
  const declared = {opening: '10', closing: '30'}
  t.is(reconcileAgencyReadings({...declared, changed: true}).volume, null)
  t.is(reconcileAgencyReadings({...declared, closing: '9'}).volume, null)
  t.is(reconcileAgencyReadings(declared, {hasPhysical: true, closing: '31'}).endIndex, null)
  t.is(reconcileAgencyReadings(declared, {hasPhysical: true, startBlocked: true}).startIndex, null)
})

test('une publication physique recouvrant la déclaration est comptée une seule fois', t => {
  const declared = {opening: '10', closing: '30'}
  const published = {hasPhysical: true, opening: '10', closing: '30', complete: true, volume: '20', allocatedVolume: '12'}
  t.is(reconcileAgencyReadings(declared, published).volume, 20)
  t.is(reconcileAgencyReadings(declared, published).allocatedVolume, 12)
  t.is(reconcileAgencyReadings(declared, {...published, complete: false}).volume, null)
  t.is(reconcileAgencyReadings(declared, {...published, volume: '19'}).volume, null)
})

test('la clôture OUGC fournit le départ de campagne uniquement en l’absence de relevé exact', t => {
  const end = {closing: '1300'}
  const fallback = reconcileAgencyReadings(end, {}, '1000')
  t.is(fallback.startIndexDate, '2025-10-31')
  t.is(fallback.startIndex, 1000)
  t.false(fallback.startDeclared)
  t.true(fallback.endDeclared)
  t.is(fallback.volume, 300)
  const exact = reconcileAgencyReadings({...end, opening: '0'}, {}, '1000')
  t.is(exact.startIndexDate, null)
  t.true(exact.startDeclared)
  t.is(exact.volume, 1300)
  for (const previous of ['0', '-1', '1301']) {
    t.is(reconcileAgencyReadings(end, {}, previous).startIndex, null)
  }
  for (const issue of [{startBlocked: true}, {minimum: '990'}, {changed: true}]) {
    t.is(reconcileAgencyReadings({...end, ...issue}, {}, '1000').startIndex, null)
  }
})

test('le préremplissage ne lève ni une contradiction ni un blocage de télérelève', t => {
  const first = new Date('2025-11-01T04:00:00Z')
  const last = new Date('2026-10-31T10:00:00Z')
  const physical = {hasPhysical: true, first, last, opening: '1100', closing: '1300'}
  const matched = reconcileAgencyReadings({closing: '1300'}, physical, '1000')
  t.is(matched.startIndex, 1100)
  t.is(matched.startObservedAt, first)
  t.is(matched.endObservedAt, last)
  t.false(matched.startDeclared)
  t.true(matched.endDeclared)
  const conflict = reconcileAgencyReadings({opening: '1200'}, physical, '1000')
  t.is(conflict.startIndex, null)
  t.false(conflict.startDeclared)
  t.is(conflict.startObservedAt, null)
  t.is(reconcileAgencyReadings({}, {...physical, opening: null, startBlocked: true}, '1000').startIndex, null)
  const partial = reconcileAgencyReadings({}, {...physical, opening: null, complete: false}, '1000')
  t.is(partial.startIndex, 1000)
  t.is(partial.volume, null)
})
