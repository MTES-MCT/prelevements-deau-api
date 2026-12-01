import test from 'ava'

import {
  markDeclarationIngestionProcessingFailed,
  markDeclarationProcessingCompleted,
  markDeclarationProcessingFailed,
  markDeclarationProcessingStarted,
  markDeclarationProcessingUploaded,
  requestDeclarationProcessing
} from '../declaration-processing.js'

function createFakeClient() {
  const state = {
    declarationUpdates: [],
    events: []
  }

  const client = {
    state,
    async $queryRaw() {
      return [{id: 'declaration-id', withdrawnAt: state.withdrawnAt}]
    },
    async $transaction(callback) {
      return callback(client)
    },
    declaration: {
      async findUnique() { return {id: 'declaration-id', withdrawnAt: state.withdrawnAt} },
      async update(update) {
        state.declarationUpdates.push(update)
        return update.data
      }
    },
    declarationProcessingEvent: {
      async create({data}) {
        state.events.push(data)
        return data
      }
    }
  }

  return client
}

test('markDeclarationProcessingUploaded trace le statut uploadé', async t => {
  const client = createFakeClient()

  await markDeclarationProcessingUploaded({
    declarationId: 'declaration-id',
    createdByUserId: 'user-id',
    metadata: {fileCount: 2},
    client
  })

  t.is(client.state.declarationUpdates[0].data.processingStatus, 'UPLOADED')
  t.deepEqual(client.state.events[0], {
    declarationId: 'declaration-id',
    status: 'UPLOADED',
    message: 'Déclaration uploadée',
    metadata: {fileCount: 2},
    createdByUserId: 'user-id'
  })
})

test('markDeclarationProcessingCompleted trace le statut terminé', async t => {
  const client = createFakeClient()

  await markDeclarationProcessingCompleted({
    declarationId: 'declaration-id',
    metadata: {sourceId: 'source-id'},
    client
  })

  t.is(client.state.declarationUpdates[0].data.processingStatus, 'COMPLETED')
  t.true(client.state.declarationUpdates[0].data.processingCompletedAt instanceof Date)
  t.deepEqual(client.state.events[0], {
    declarationId: 'declaration-id',
    status: 'COMPLETED',
    message: 'Traitement terminé',
    metadata: {sourceId: 'source-id'},
    createdByUserId: null
  })
})

test('requestDeclarationProcessing marque QUEUED quand l’orchestration accepte', async t => {
  const client = createFakeClient()

  const result = await requestDeclarationProcessing({
    declarationId: 'declaration-id',
    createdByUserId: 'user-id',
    required: true,
    metadata: {fileCount: 1},
    async notify(payload) {
      t.deepEqual(payload, {
        declarationId: 'declaration-id',
        required: true
      })

      return {
        queued: true,
        jobId: 'job-id'
      }
    },
    client
  })

  t.deepEqual(result, {queued: true, jobId: 'job-id'})
  t.is(client.state.declarationUpdates[0].data.processingStatus, 'QUEUED')
  t.is(client.state.declarationUpdates[0].data.processingJobId, 'job-id')
  t.deepEqual(client.state.events[0], {
    declarationId: 'declaration-id',
    status: 'QUEUED',
    message: 'Traitement demandé',
    metadata: {
      fileCount: 1,
      orchestration: {
        queued: true,
        jobId: 'job-id'
      }
    },
    createdByUserId: 'user-id'
  })
})

test('requestDeclarationProcessing marque FAILED quand l’orchestration échoue', async t => {
  const client = createFakeClient()
  const error = new Error('hook failed')

  await t.throwsAsync(
    requestDeclarationProcessing({
      declarationId: 'declaration-id',
      replay: true,
      async notify() {
        throw error
      },
      client
    }),
    {message: 'hook failed'}
  )

  t.is(client.state.declarationUpdates[0].data.processingStatus, 'FAILED')
  t.is(client.state.declarationUpdates[0].data.processingError, 'hook failed')
  t.deepEqual(client.state.events[0], {
    declarationId: 'declaration-id',
    status: 'FAILED',
    message: 'hook failed',
    metadata: {
      replay: true
    },
    createdByUserId: null
  })
})

test('markDeclarationProcessingFailed accepte un client déjà transactionnel', async t => {
  const client = createFakeClient()
  delete client.$transaction

  await markDeclarationProcessingFailed({
    declarationId: 'declaration-id',
    error: new Error('No importable series'),
    client
  })

  t.is(client.state.events[0].message, 'No importable series')
  t.is(client.state.declarationUpdates[0].data.processingStatus, 'FAILED')
})

test('une erreur d’ingestion tardive ne remplace pas un succès ou un nouveau rejeu', async t => {
  const client = createFakeClient()
  const startedAt = new Date('2026-10-20T08:00:00Z')
  client.declaration.updateMany = async query => {
    t.deepEqual(query.where, {
      id: 'declaration-id',
      processingStartedAt: startedAt,
      processingQueuedAt: null,
      withdrawnAt: null,
      processingStatus: {notIn: ['COMPLETED', 'WITHDRAWN']}
    })
    return {count: 0}
  }
  client.source = {
    async findUnique() {
      t.fail('Une tentative obsolète ne doit pas modifier la source')
    }
  }

  t.deepEqual(await markDeclarationIngestionProcessingFailed({
    declarationId: 'declaration-id',
    expectedProcessingStartedAt: startedAt,
    error: new Error('Late failure'),
    client
  }), {recorded: false, sourceId: null})
  t.is(client.state.events.length, 0)
})

test('un échec avant création de source reste visible sur la déclaration', async t => {
  const client = createFakeClient()
  client.declaration.updateMany = async update => {
    client.state.declarationUpdates.push(update)
    return {count: 1}
  }
  client.source = {async findUnique() { return null }}

  t.deepEqual(await markDeclarationIngestionProcessingFailed({
    declarationId: 'declaration-id',
    expectedProcessingStartedAt: null,
    error: new Error('Source preparation failed'),
    client
  }), {recorded: true, sourceId: null})
  t.is(client.state.declarationUpdates[0].data.processingStatus, 'FAILED')
  t.is(client.state.events[0].message, 'Source preparation failed')
})

test('après le retrait, aucun événement de traitement ou nouvel envoi au worker', async t => {
  const client = createFakeClient()
  client.state.withdrawnAt = new Date()
  const options = {declarationId: 'declaration-id', client, notify() { t.fail('Envoi inattendu') }}
  await Promise.all([markDeclarationProcessingUploaded, markDeclarationProcessingStarted,
    markDeclarationProcessingCompleted, markDeclarationProcessingFailed, requestDeclarationProcessing].map(async mark => {
    const error = await t.throwsAsync(mark(options))
    t.is(error.status, 410)
    t.is(error.data.code, 'DECLARATION_WITHDRAWN')
  }))
  t.deepEqual(client.state.events, [])
  t.deepEqual(client.state.declarationUpdates, [])
})

test('un retrait pendant la mise en file reste définitif même après l’acquittement ou l’échec du webhook', async t => {
  await Promise.all([{queued: true, jobId: 'en-cours'}, {queued: false}, new Error('Délai expiré')].map(async result => {
    const client = createFakeClient()
    const error = await t.throwsAsync(requestDeclarationProcessing({
      declarationId: 'declaration-id', client,
      async notify() {
        client.state.withdrawnAt = new Date()
        if (result instanceof Error) throw result
        return result
      }
    }))
    t.is(error.status, 410)
    t.is(error.data.code, 'DECLARATION_WITHDRAWN')
    t.deepEqual(client.state.events, [])
    t.deepEqual(client.state.declarationUpdates, [])
  }))
})
