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
