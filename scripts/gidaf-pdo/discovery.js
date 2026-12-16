import {setTimeout as delay} from 'node:timers/promises'

const ICPE_URL = 'https://www.georisques.gouv.fr/api/v1/installations_classees'
const GIDAF_URL = 'https://gidaf.developpement-durable.gouv.fr/api/partenaires/etablissements'
const PAGE_SIZE = 100
const MAX_BYTES = 32 * 1024 * 1024
const RETRYABLE = new Set([408, 429, 500, 502, 503, 504])
const GIDAF_ABSENCES = new Map([
  ['error.diffusion.export.analyseValideeNotFound', 'no-analysis'],
  ['error.etablissement.notFound', 'unknown-site']
])
const nextStart = new Map()

// Reserve a slot per host, including retries, if several sites are being read together.
async function throttle(url, sleep) {
  const host = new URL(url).hostname
  const now = Date.now()
  const start = Math.max(now, nextStart.get(host) ?? 0)
  nextStart.set(host, start + (host === 'www.georisques.gouv.fr' ? 215 : 250))
  if (start > now) await sleep(start - now)
}

async function bodyWithinLimit(response, limit) {
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel()
    throw new Error('Réponse trop volumineuse.')
  }
  const chunks = []
  let length = 0
  for await (const chunk of response.body ?? []) {
    length += chunk.byteLength
    if (length > limit) throw new Error('Réponse trop volumineuse.')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, length)
}

async function request(url, {fetchImpl = fetch, sleep = delay, timeoutMs = 30_000} = {}) {
  for (let attempt = 0; ; attempt++) {
    await throttle(url, sleep)
    let retryMs = 1000 * 2 ** attempt
    try {
      const response = await fetchImpl(url, {
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {'User-Agent': 'PartageonsLeau-GIDAF/1.0'}
      })
      const body = await bodyWithinLimit(response, response.ok ? MAX_BYTES : 32 * 1024)
      if (!RETRYABLE.has(response.status) || attempt >= 2) return {response, body}
      const hint = response.headers.get('retry-after')
      if (hint) {
        const requested = /^\d+$/.test(hint) ? Number(hint) * 1000 : Date.parse(hint) - Date.now()
        if (requested > 60_000) return {response, body}
        if (Number.isFinite(requested)) retryMs = Math.max(retryMs, requested)
      }
    } catch (error) {
      if (attempt >= 2 || !['TypeError', 'TimeoutError', 'AbortError'].includes(error.name)) throw error
    }
    await sleep(retryMs)
  }
}

function normalizeSite(row) {
  const aiot = String(row.codeAIOT ?? '').trim()
  const siret = String(row.siret ?? '').trim()
  const coordinate = x => (typeof x === 'number' || (typeof x === 'string' && x.trim())) && Number.isFinite(Number(x)) ? Number(x) : null
  return {
    code: /^\d{1,10}$/.test(aiot) ? aiot.padStart(10, '0') : null,
    siret: /^\d{14}$/.test(siret) ? siret : null,
    name: String(row.raisonSociale ?? '').trim() || null,
    longitude: coordinate(row.longitude),
    latitude: coordinate(row.latitude),
    codeInsee: row.codeInsee || null,
    commune: row.commune || null,
    etatActivite: row.etatActivite || null
  }
}

async function* departmentPages(department, options) {
  let total
  let seen = 0
  for (let page = 1; ; page++) {
    const url = new URL(ICPE_URL)
    url.search = new URLSearchParams({departement: department, page: String(page), page_size: String(PAGE_SIZE)})
    const {response, body} = await request(url, options)
    if (!response.ok) throw new Error(`Géorisques : HTTP ${response.status} (département ${department}, page ${page}).`)
    const result = JSON.parse(body.toString('utf8'))
    if (result.page !== page || !Array.isArray(result.data) || !Number.isSafeInteger(result.results) || result.results < 0
      || result.total_pages !== Math.ceil(result.results / PAGE_SIZE) || (page > 1 && result.results !== total)) {
      throw new Error(`Pagination Géorisques incohérente (département ${department}, page ${page}).`)
    }
    total = result.results
    if (result.data.length !== Math.min(PAGE_SIZE, total - seen)) {
      throw new Error(`Page Géorisques incomplète (département ${department}, page ${page}).`)
    }
    yield result.data.map(normalizeSite)
    seen += result.data.length
    if (seen === total) return
  }
}

async function zoneScope(client, identifier) {
  if (typeof identifier !== 'string' || !identifier.trim()) throw new Error('Un code ou un UUID de zone est requis.')
  const matches = await client.$queryRaw`
    SELECT id, code, name, type::text, coordinates IS NOT NULL AND NOT ST_IsEmpty(coordinates) AS "hasGeometry"
    FROM "Zone" WHERE code = ${identifier} OR id::text = lower(${identifier})
  `
  if (matches.length !== 1 || !matches[0].hasGeometry) throw new Error('Zone inconnue, ambiguë ou sans géométrie.')
  const {id, code, name, type} = matches[0]
  const rows = await client.$queryRaw`
    SELECT department.code FROM "Zone" department JOIN "Zone" area ON area.id = ${id}::uuid
    WHERE department.type = 'DEPARTEMENT' AND ST_Intersects(department.coordinates, area.coordinates)
    ORDER BY department.code
  `
  const departments = rows.map(row => {
    const match = /^dep-(\d{2,3}|2[AB])$/i.exec(row.code)
    if (!match) throw new Error(`Code de département PE inattendu : ${row.code}.`)
    return match[1].toUpperCase()
  })
  if (!departments.length) throw new Error('Aucun département ne recoupe la géométrie de la zone.')
  return {zone: {id, code, name, type}, departments}
}

function registerSite(site, department, sites, ambiguous, issues) {
  if (!site.code) {
    issues.push({reason: 'invalid-code-aiot', department, name: site.name})
    return
  }
  if (ambiguous.has(site.code)) return
  const previous = sites.get(site.code)
  if (previous && ((site.siret && previous.siret && previous.siret !== site.siret)
    || previous.longitude !== site.longitude || previous.latitude !== site.latitude || previous.name !== site.name)) {
    issues.push({reason: 'ambiguous-code-aiot', code: site.code, department})
    ambiguous.add(site.code)
    sites.delete(site.code)
    return
  }
  if (!previous || (!previous.siret && site.siret)) sites.set(site.code, site)
}

export function withSharedSiretCodes(sites) {
  const bySiret = new Map()
  for (const site of sites) {
    if (!site.siret) continue
    const codes = bySiret.get(site.siret) ?? []
    codes.push(site.code)
    bySiret.set(site.siret, codes)
  }
  return sites.map(site => {
    const shared = bySiret.get(site.siret) ?? []
    return {...site, sharedSiretCodes: shared.length > 1 ? shared : []}
  })
}

export async function discoverSites(client, identifier, options = {}) {
  const {zone, departments} = await zoneScope(client, identifier)
  options.authorizeZone?.(zone)
  const sites = new Map()
  const ambiguous = new Set()
  const issues = []
  for (const department of departments) {
    for await (const page of departmentPages(department, options)) {
      const located = page.filter(site => {
        if (site.longitude != null && site.latitude != null && Math.abs(site.longitude) <= 180 && Math.abs(site.latitude) <= 90) return true
        issues.push({reason: 'missing-or-invalid-coordinates', department, code: site.code})
        return false
      })
      if (!located.length) continue
      const members = await client.$queryRaw`
        SELECT p.ord::int - 1 AS idx FROM "Zone" z,
          jsonb_array_elements(${JSON.stringify(located.map(s => [s.longitude, s.latitude]))}::jsonb) WITH ORDINALITY AS p(xy, ord)
        WHERE z.id = ${zone.id}::uuid AND ST_Covers(z.coordinates,
          ST_SetSRID(ST_MakePoint((p.xy->>0)::float8, (p.xy->>1)::float8), 4326))
        ORDER BY p.ord
      `
      for (const {idx} of members) {
        const site = located[idx]
        registerSite(site, department, sites, ambiguous, issues)
      }
    }
  }
  const sorted = [...sites.values()].sort((a, b) => a.code.localeCompare(b.code))
  for (const site of sorted) {
    if (!site.siret) issues.push({reason: 'missing-or-invalid-siret', code: site.code})
    if (!site.name) issues.push({reason: 'missing-company-name', code: site.code})
  }
  return {zone, departments, sites: sorted, issues}
}

export async function fetchGidafWorkbook(code, year, options = {}) {
  if (!/^\d{10}$/.test(String(code)) || !/^\d{4}$/.test(String(year))) throw new Error('Code inspection ou année GIDAF invalide.')
  try {
    const {response, body} = await request(`${GIDAF_URL}/${code}/PDO/${year}`, options)
    if (response.status === 404) {
      let explanation
      try {
        explanation = JSON.parse(body.toString('utf8'))
      } catch {
        // Routing errors (for example an HTML 404) are not evidence of an absent dataset.
      }
      const absence = GIDAF_ABSENCES.get(explanation?.errorCode)
      if (absence) return {status: absence, message: explanation.title}
    }
    if (!response.ok) return {status: 'error', message: `GIDAF : HTTP ${response.status}.`}
    const disposition = response.headers.get('content-disposition') || ''
    const filename = /(?:^|;)\s*filename="([^"]+)"/i.exec(disposition)?.[1]
    if (!filename?.startsWith(`${code}_`) || !filename.endsWith(`_${year}.xlsx`)) {
      return {status: 'error', message: 'Le fichier GIDAF ne confirme pas le code établissement et l’année demandés.'}
    }
    if (!body.subarray(0, 4).equals(Buffer.from([0x50, 0x4B, 0x03, 0x04]))) {
      return {status: 'error', message: 'GIDAF a renvoyé un fichier qui ne porte pas la signature XLSX attendue.'}
    }
    return {status: 'ok', buffer: body}
  } catch (error) {
    return {status: 'error', message: `Lecture GIDAF impossible : ${error.message}`}
  }
}
