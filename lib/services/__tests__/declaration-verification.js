import test from 'ava'
import {verificationAccess} from '../declaration-verification.js'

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
