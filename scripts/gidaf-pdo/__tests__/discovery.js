import test from 'ava'
import {discoverSites, fetchGidafWorkbook} from '../discovery.js'

const code = '0000000123'
const siret = '12345678901234'
const area = {id: '00000000-0000-4000-8000-000000000001', code: 'sage-TEST', name: 'Test', type: 'SAGE', hasGeometry: true}
const noWait = async () => {}

function site(n, fields) {
  return {codeAIOT: String(n).padStart(10, '0'), raisonSociale: 'Site de test', siret, latitude: 0.6, longitude: 0.1, ...fields}
}

function mockClient(zones, departments) {
  return {$queryRaw: async (parts, ...params) => {
    const sql = parts.join('?')
    if (sql.includes('AS "hasGeometry"')) return zones
    if (sql.includes('ST_Intersects(')) return departments.map(value => ({code: value}))
    if (!sql.includes('ST_Covers(z.coordinates,')) throw new Error('test : requête géographique inattendue')
    // Rectangle fermé [0,1] x [0,1] pour la fixture.
    return JSON.parse(params[0]).flatMap(([x, y], idx) => x >= 0 && x <= 1 && y >= 0 && y <= 1 ? [{idx}] : [])
  }}
}

function georisques(data, total, page) {
  return Response.json({page, total_pages: Math.ceil(total / 100), results: total, data, next: 'http://remote.invalid/'})
}

test('la découverte parcourt chaque page départementale et conserve les ICPE en bord de zone', async t => {
  const calls = []
  const rows = [
    ...Array.from({length: 98}, (_, i) => site(i + 1000, {latitude: -1})),
    site(123, {latitude: 1}), site(987, {latitude: null})
  ]
  const fetchImpl = async url => {
    calls.push(url)
    const page = Number(url.searchParams.get('page'))
    const department = url.searchParams.get('departement')
    if (department === '26') return georisques(page === 1 ? rows : [site(125, {siret: ''})], 101, page)
    return georisques([site(123, {latitude: 1}), site(126, {codeAIOT: 'a1B'})], 2, 1)
  }
  const result = await discoverSites(mockClient([area], ['dep-26', 'dep-38']), area.id, {fetchImpl, sleep: noWait})
  t.deepEqual(calls.map(url => [url.host, url.searchParams.get('departement'), url.searchParams.get('page')]), [
    ['www.georisques.gouv.fr', '26', '1'], ['www.georisques.gouv.fr', '26', '2'], ['www.georisques.gouv.fr', '38', '1']
  ])
  t.deepEqual(result.sites.map(s => [s.code, s.siret]), [[code, siret], ['0000000125', null]])
  t.deepEqual(result.issues.map(x => x.reason).sort(), ['invalid-code-aiot', 'missing-or-invalid-coordinates', 'missing-or-invalid-siret'])
  t.deepEqual(result.departments, ['26', '38'])
})

test('une identité divergente est signalée, une zone inconnue et une page incomplète échouent', async t => {
  const client = mockClient([area], ['dep-2A'])
  const rows = [site(123), site(123, {siret: '99999999999999'})]
  const opts = {fetchImpl: async () => georisques(rows, rows.length, 1), sleep: noWait}
  const result = await discoverSites(client, area.code, opts)
  t.deepEqual(result.sites, [])
  t.is(result.issues[0].reason, 'ambiguous-code-aiot')
  await t.throwsAsync(discoverSites(mockClient([], []), 'inconnue', opts), {message: /Zone inconnue/})
  await t.throwsAsync(discoverSites(client, area.code, {
    fetchImpl: async () => georisques([], 101, 1), sleep: noWait
  }), {message: /incomplète/})
})

function workbookResponse(filename, body = Buffer.from([0x50, 0x4B, 0x03, 0x04])) {
  return new Response(body, {headers: {'content-disposition': `attachment; filename="${filename}"`}})
}

test('le téléchargement vérifie le code, l’année et le format du classeur, après un rejet transitoire', async t => {
  const urls = []
  const filename = `${code}_Consommation en eau_2026.xlsx`
  const opts = {sleep: noWait, fetchImpl: async url => {
    urls.push(String(url))
    return urls.length === 1 ? new Response(null, {status: 429, headers: {'retry-after': '1'}}) : workbookResponse(filename)
  }}
  const {status, buffer} = await fetchGidafWorkbook(code, 2026, opts)
  t.is(status, 'ok')
  t.true(Buffer.isBuffer(buffer))
  t.deepEqual(urls, Array(2).fill(`https://gidaf.developpement-durable.gouv.fr/api/partenaires/etablissements/${code}/PDO/2026`))
  for (const response of [workbookResponse('autre.xlsx'), workbookResponse(filename, 'page html')]) {
    const bad = await fetchGidafWorkbook(code, 2026, {sleep: noWait, fetchImpl: async () => response})
    t.is(bad.status, 'error')
  }
})

test('seuls les deux codes métier GIDAF font foi pour une absence de données', async t => {
  for (const [status, errorCode, expected] of [
    [404, 'error.etablissement.notFound', 'unknown-site'],
    [404, 'error.diffusion.export.analyseValideeNotFound', 'no-analysis'],
    [404, 'autre', 'error'], [403, 'error.etablissement.notFound', 'error'], [400, 'error.badRequest', 'error']
  ]) {
    const result = await fetchGidafWorkbook(code, 2026, {
      sleep: noWait, fetchImpl: async () => Response.json({errorCode}, {status})
    })
    t.is(result.status, expected)
    t.false('buffer' in result)
  }
  await t.throwsAsync(fetchGidafWorkbook('../123', 2026), {message: /invalide/})
})
