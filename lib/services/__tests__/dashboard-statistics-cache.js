import test from 'ava'

import {createDashboardStatisticsCache} from '../dashboard-statistics-cache.js'

test('identical territorial queries share in-flight work and results until the database snapshot changes', async t => {
  let snapshot = '1:2:'
  let reads = 0
  let finish
  const startRequest = createDashboardStatisticsCache({readSnapshot: async () => snapshot})
  const load = async () => {
    reads++
    return new Promise(resolve => { finish = resolve })
  }
  const first = startRequest()('same zone and filters', load)
  const second = startRequest()('same zone and filters', load)
  await Promise.resolve()
  finish(12)
  t.deepEqual(await Promise.all([first, second]), [12, 12])
  t.is(await startRequest()('same zone and filters', () => 34), 12)
  t.is(await startRequest()('different zone or filters', () => 7), 7)
  t.is(reads, 1)
  snapshot = '2:3:'
  t.is(await startRequest()('same zone and filters', () => 34), 34)
})

test('a write during an aggregate or a failed read never populates the cache', async t => {
  let snapshot = 'a'
  const startRequest = createDashboardStatisticsCache({readSnapshot: async () => snapshot})
  await startRequest()('old', () => {
    snapshot = 'b'
    return 1
  })
  t.is(await startRequest()('old', () => 2), 2)
  await t.throwsAsync(startRequest()('failed', async () => { throw new Error('read failed') }))
  t.is(await startRequest()('failed', () => 3), 3)
})

test('cache memory is bounded and a late result cannot displace a more recent read', async t => {
  let snapshot = 'a'
  let finish
  const startRequest = createDashboardStatisticsCache({readSnapshot: async () => snapshot, maxEntries: 1, maxEntryBytes: 8})
  const old = startRequest()('zone', () => new Promise(resolve => { finish = resolve }))
  await Promise.resolve()
  snapshot = 'b'
  t.is(await startRequest()('zone', () => 2), 2)
  finish(1)
  t.is(await old, 1)
  t.is(await startRequest()('zone', () => 3), 2)
  await startRequest()('other', () => 'too large to store')
  t.is(await startRequest()('other', () => 4), 4)
  t.is(await startRequest()('zone', () => 5), 5)
})

test('the total size limit evicts the least recently used series', async t => {
  const startRequest = createDashboardStatisticsCache({readSnapshot: async () => 'a', maxBytes: 8})
  const read = startRequest()
  await read('one', () => 'ab')
  await read('two', () => 'cd')
  t.is(await read('one', () => 'unexpected'), 'ab')
  await read('three', () => 'ef')
  t.is(await read('two', () => 'new result'), 'new result')
})
