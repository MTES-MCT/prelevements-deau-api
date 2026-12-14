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
  t.is(fallback.startSource, 'Fichier OUGC')
  t.is(fallback.endSource, 'Saisie manuelle')
  t.is(fallback.startIndex, 1000)
  t.false(fallback.startDeclared)
  t.true(fallback.endDeclared)
  t.is(fallback.volume, 300)
  const exact = reconcileAgencyReadings({...end, opening: '0'}, {}, '1000')
  t.is(exact.startIndexDate, null)
  t.true(exact.startDeclared)
  t.is(exact.startSource, 'Saisie manuelle')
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
  t.is(conflict.startSource, null)
  t.is(conflict.startDeclaredSource, null)
  t.false(conflict.startDeclared)
  t.is(conflict.startObservedAt, null)
  t.is(reconcileAgencyReadings({}, {...physical, opening: null, startBlocked: true}, '1000').startIndex, null)
  const partial = reconcileAgencyReadings({}, {...physical, opening: null, complete: false}, '1000')
  t.is(partial.startIndex, 1000)
  t.is(partial.volume, null)
})

test('la source suit chaque index retenu et distingue la collecte manuelle du flux fournisseur', t => {
  const manual = {opening: '0', openingSources: 'MANUAL'}
  const physical = {hasPhysical: true, opening: '0', openingProvider: 'manual-collection',
    closing: '100', closingProvider: 'rives-et-eaux', complete: true, volume: '100'}
  const mixed = reconcileAgencyReadings(manual, physical)
  t.is(mixed.startSource, 'Saisie manuelle')
  t.is(mixed.endSource, 'Télérelève')
  t.is(mixed.shortRemark, null)
  t.is(reconcileAgencyReadings({}, physical).startSource, 'Saisie manuelle')
  const both = reconcileAgencyReadings(manual, {...physical, openingProvider: 'rives-et-eaux'})
  t.is(both.startSource, 'Saisie manuelle et télérelève')
  t.is(both.startDeclaredSource, 'Saisie manuelle')
  t.is(both.endDeclaredSource, null)
  const blocked = reconcileAgencyReadings({...manual, endBlocked: true}, physical)
  t.is(blocked.endSource, null)
  t.is(blocked.shortRemark, null)
})

test('les dépôts et les API ne sont pas assimilés à une saisie manuelle', t => {
  const imports = reconcileAgencyReadings({opening: '0', closing: '0', openingSources: 'SPREADSHEET', closingSources: 'API'})
  t.is(imports.startSource, 'Fichier')
  t.is(imports.endSource, 'API')
  t.is(imports.volume, 0)
  t.is(imports.shortRemark, null)
  const unknown = reconcileAgencyReadings({opening: '0', openingSources: 'NONE'})
  t.is(unknown.startSource, 'Déclaration')
  t.is(unknown.endSource, null)
  t.is(unknown.shortRemark, null)
})

test('le motif dédié est conservé sans le confondre avec un commentaire ou une incohérence', t => {
  const change = {opening: '50', changed: true, changeReason: 'Compteur remplacé', comment: 'Autre sujet'}
  const reported = reconcileAgencyReadings(change)
  t.true(reported.changed)
  t.is(reported.changeReason, change.changeReason)
  t.is(reported.shortRemark, 'Changement de compteur signalé')
  const inherited = reconcileAgencyReadings({...change, changeReported: false, changeReason: null, closing: '60'})
  t.is(inherited.changeReason, null)
  t.is(inherited.shortRemark, null)
  t.false(inherited.changed)
  t.is(inherited.volume, null)
  const corrected = reconcileAgencyReadings({...change, changed: false, closing: '60'})
  t.is(corrected.changeReason, null)
  t.is(corrected.shortRemark, null)
  t.is(corrected.volume, 10)
})

test('deux index sans volume sont expliqués sans recalculer une publication incomplète', t => {
  const readings = {opening: '800', closing: '1200'}
  const telemetry = {hasPhysical: true, hasTelemetry: true, complete: false}
  const incomplete = reconcileAgencyReadings(readings, telemetry)
  t.is(incomplete.volume, null)
  t.is(incomplete.shortRemark, 'Télérelève incomplète')
  t.is(reconcileAgencyReadings(readings, {...telemetry, hasTelemetry: false}).shortRemark, 'Publication incomplète')
  t.is(reconcileAgencyReadings({...readings, closing: '700'}).shortRemark, 'Index contradictoires')
  t.is(reconcileAgencyReadings({...readings, conflict: true}).shortRemark, 'Index contradictoires')
  t.is(reconcileAgencyReadings(readings, {...telemetry, complete: true, volume: '350'}).shortRemark,
    'Écart entre les index et les volumes publiés')
})
