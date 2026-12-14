import test from 'ava'
import {verifyReviewedSeries} from '../verify-history.js'

function fixture() {
  const reviewHash = 'a'.repeat(64)
  const family = {pointPrelevementId: 'point', preleveurUserId: 'user', flowType: 'PRELEVEMENT'}
  const chunk = {...family, sourceId: 'before', id: 'old', seriesKey: 'old-key', contentHash: 'old-hash',
    metadata: {valueType: 'cumulative', nativeLatestDepositResolution: {reviewHash, replacedValueIds: ['removed']}}}
  const parent = {...family, sourceId: 'after', id: 'parent', seriesKey: 'key', contentHash: 'hash',
    instructionStatus: 'REJECTED', metadata: {valueType: 'cumulative'}}
  const child = {...family, sourceId: 'after', id: 'child', instructionStatus: 'VALIDATED',
    source: {status: 'COMPLETED', declaration: {importSourceId: 'reunion:DN:80149:2', withdrawnAt: null}},
    metadata: {valueType: 'cumulative', nativeLatestDepositResolution: {reviewHash, decisionField: 'dateDepot'},
      nativeOverlapRecovery: {version: 1, parentChunkId: 'parent', parentSeriesKey: 'key', parentContentHash: 'hash'}}}
  const day = offset => new Date(Date.UTC(2026, 0, offset))
  const measure = {value: '1.25', unit: 'm³', frequency: '1 day', metricTypeCode: 'volume', valueKind: 'DECLARED',
    periodStart: day(2), periodEnd: day(3)}
  const original = {...measure, metadata: {cell: 'C2'}, remark: null}
  const retained = {...original, periodStart: day(1), periodEnd: day(2), metadata: {cell: 'C1'}}
  const winner = {...original, value: '2', periodStart: new Date(+day(2) + 3600000), periodEnd: new Date(+day(3) + 3600000),
    id: 'winner', chunk: parent, metadata: {cell: 'D2'}}
  const published = {...winner, id: 'published', chunk: child,
    metadata: {...winner.metadata, nativeOverlapRecovery: {originalValueId: 'winner', originalChunkId: 'parent'}}}
  const winnerDateDepot = day(5).toISOString(), loserDateDepot = day(4).toISOString()
  const audit = {...measure, conflictPolicy: 'REUNION_DN_LATEST_DEPOSIT', replacedChunkId: 'old', replacedSourceId: 'before',
    replacedChunkValueId: 'removed', replacementChunkId: 'child', replacementSourceId: 'after', replacementChunkValueId: 'published',
    pointPrelevementId: 'point', metadata: {reviewHash, originalChunk: structuredClone(chunk),
      originalValue: {...structuredClone(original), id: 'removed', chunkId: 'old'}, winnerDateEvidence: {dateDepot: winnerDateDepot},
      loserDateEvidence: {dateDepot: loserDateDepot}, decision: {winnerDossier: '2', loserDossier: '1', pointId: 'point',
        publicationValueId: 'published', loserValueId: 'removed', winnerValueId: 'winner', winnerDateDepot, loserDateDepot}}}
  const expected = structuredClone([retained, original])
  const live = [retained], related = [winner, published], audits = [audit]
  const prisma = {chunkValue: {findMany: ({where}) => where.id ? related : live}}
  return {chunk, live, child, winner, published, related, audits, audit, run: () => verifyReviewedSeries(prisma, chunk, expected, '80149:1', audits)}
}

test('reprise DN : la mesure arbitrée reste archivée et le dépôt gagnant partiellement superposé reste visible', async t => {
  t.deepEqual(await fixture().run(), {ok: true, actual: 1, samples: 1, reviewedReplacements: 1})
})

test('reprise DN : aucune disparition, republication ou altération ne peut être compensée par un arbitrage', async t => {
  for (const corrupt of [
    f => f.audits.pop(),
    f => f.related.pop(),
    f => f.live.pop(),
    f => f.live.push(f.audit.metadata.originalValue),
    f => f.related.push(f.audit.metadata.originalValue),
    f => { f.live[0].metadata.cell = 'C9' },
    f => { f.audit.metadata.originalValue.metadata.cell = 'D9' },
    f => { f.audit.metadata.originalValue.value = '10' },
    f => { f.audit.periodStart = new Date(0) },
    f => { f.audit.conflictPolicy = 'NATIVE_REIMPORT' },
    f => { f.audit.metadata.reviewHash = 'b'.repeat(64) },
    f => { f.child.metadata.nativeLatestDepositResolution.reviewHash = 'b'.repeat(64) },
    f => { f.child.instructionStatus = 'REJECTED' },
    f => { f.child.source.declaration.withdrawnAt = new Date() },
    f => { f.child.preleveurUserId = 'other' },
    f => { f.child.pointPrelevementId = 'other' },
    f => { f.child.metadata.profondeur = '10' },
    f => { f.child.source.status = 'PROCESSING' },
    f => { f.published.value = '10' },
    f => { f.winner.periodStart = new Date(0) },
    f => { f.published.metadata.cell = 'Z9' }
  ]) {
    const input = fixture()
    corrupt(input)
    const result = await input.run()
    t.false(result.ok, String(corrupt))
    t.falsy(result.reviewedReplacements)
  }
})
