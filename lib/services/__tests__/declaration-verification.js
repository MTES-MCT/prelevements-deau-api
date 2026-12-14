import test from 'ava'
import {priorDnDecisions, verificationAccess} from '../declaration-verification.js'

test('une déclaration DN sans point associé relève du territoire du dossier', async t => {
  const agent = {id: 'agent', role: 'INSTRUCTOR'}
  const client = {
    instructorZone: {findMany: async () => [{zoneId: 'territoire-agent'}]},
    declaration: {findUnique: async () => ({importSourceId: 'reunion:DN:80149:1', declarantUserId: 'preleveur', source: {chunks: []}})},
    externalDeclarationRecord: {findUnique: async ({where: {declarationId}}) => ({zoneId: declarationId})}
  }
  t.deepEqual(await verificationAccess(client, agent, 'territoire-agent'), {canRead: true, canVerify: true})
  t.deepEqual(await verificationAccess(client, agent, 'autre-territoire'), {canRead: false, canVerify: false})
})

test('DN historise chaque retour à clarifier et les acceptations antérieures sans compter le dépôt initial', t => {
  const step = (state, day, emailAgentTraitant) => ({state, dateTraitement: new Date(Date.UTC(2026, 0, day)).toISOString(), emailAgentTraitant})
  const history = [
    step('en_construction', 1), step('en_instruction', 1),
    step('en_construction', 2, 'agent@example.test'), step('en_construction', 3),
    step('en_instruction', 4), step('accepte', 5), step('en_instruction', 6),
    step('en_construction', 7), step('en_instruction', 8), step('accepte', 9)
  ]
  const latest = {status: 'VERIFIE', occurredAt: history.at(-1).dateTraitement, id: 'a', createdAt: new Date()}
  const events = priorDnDecisions(history, [latest])
  t.deepEqual(events.map(e => [e.status, e.occurredAt.getUTCDate(), e.author]), [
    ['A_CLARIFIER', 7, null], ['VERIFIE', 5, null], ['A_CLARIFIER', 2, 'agent@example.test']
  ])
  t.deepEqual(priorDnDecisions(history, [latest]), events)
  t.is(new Set(events.map(e => e.id)).size, 3)
  t.true(events.every(e => e.origin === 'DN' && !e.revision && e.createdAt === latest.createdAt))
  t.deepEqual(priorDnDecisions(history, [latest, ...events]), [])
  t.deepEqual(priorDnDecisions(history, []), [])
  t.deepEqual(priorDnDecisions(null, [latest]), [])
})
