import fs from 'node:fs/promises'

import test from 'ava'

import {
  AUDIT_ACTIONS,
  findAuditAction,
  getAuditActionOptions
} from '../catalog.js'

const EXEMPT_MUTATIONS = new Set([
  'POST /admin/declaration-notifications/email-preview',
  'POST /declarations/prepare-upload', // Scanner readiness only. The actual upload is audited.
  'POST /declarations/quick/conflicts',
  'POST /declarations/quick/preview',
  'POST /declarations/:declarationId/quick/preview',
  'POST /declarations/:declarationId/withdrawal/preview', // Transaction rolled back; the confirmed DELETE is audited.
  'POST /points-prelevement/batch',
  // Un marqueur mensuel agrégé, pas un événement métier ou de sécurité :
  // ne pas ajouter de journal détaillé contenant l’IP et le contexte de navigation.
  'POST /users/me/activity'
])
const SENSITIVE_READS = [
  '/admin/agents',
  '/admin/agents/11111111-1111-4111-8111-111111111111',
  '/admin/audit-events',
  '/admin/password-accesses',
  '/declarations/11111111-1111-4111-8111-111111111111',
  '/declarations/telemetry-sources/11111111-1111-4111-8111-111111111111',
  '/documents/11111111-1111-4111-8111-111111111111',
  '/exports/11111111-1111-4111-8111-111111111111/download',
  '/service-accounts/me/declarants',
  '/service-accounts/meter-streams',
  '/service-accounts/territorial-imports/sites',
  '/exploitations/11111111-1111-4111-8111-111111111111/meters/22222222-2222-4222-8222-222222222222/readings',
  '/service-accounts/declarants/11111111-1111-4111-8111-111111111111/context',
  '/service-accounts/declarations/11111111-1111-4111-8111-111111111111/processing-context',
  '/sources/11111111-1111-4111-8111-111111111111',
  '/zones/11111111-1111-4111-8111-111111111111/suivi-declarations/export',
  '/campaigns/11111111-1111-4111-8111-111111111111/responses',
  '/campaigns/11111111-1111-4111-8111-111111111111/responses/22222222-2222-4222-8222-222222222222',
  '/campaigns/11111111-1111-4111-8111-111111111111/results',
  '/campaigns/11111111-1111-4111-8111-111111111111/export'
]

function extractMutationRoutes(source) {
  const routes = new Set()
  const directRoutePattern = /app\.(post|put|patch|delete)\(\s*['`]([^'`]+)['`]/g
  const chainedRoutePattern = /app\.route\(\s*['`]([^'`]+)['`]\s*\)([\s\S]*?)(?=^[\t ]*(?:app\.|\/\*|\/\/|return app))/gm

  for (const match of source.matchAll(directRoutePattern)) {
    routes.add(`${match[1].toUpperCase()} ${match[2]}`)
  }

  for (const routeMatch of source.matchAll(chainedRoutePattern)) {
    const path = routeMatch[1]

    for (const methodMatch of routeMatch[2].matchAll(/\.(post|put|patch|delete)\(/g)) {
      routes.add(`${methodMatch[1].toUpperCase()} ${path}`)
    }
  }

  return [...routes].sort()
}

test('le catalogue possède des codes d’action uniques', t => {
  const types = AUDIT_ACTIONS.map(action => action.type)
  t.is(new Set(types).size, types.length)
})

test('les validations de campagne retirées ne produisent plus d’événement mais restent filtrables dans l’historique', t => {
  const path = '/campaigns/11111111-1111-4111-8111-111111111111/meters/22222222-2222-4222-8222-222222222222'
  t.is(findAuditAction('GET', `${path}/review`), null)
  t.is(findAuditAction('POST', `${path}/approve`), null)
  const historical = getAuditActionOptions().find(group => group.category === 'CAMPAIGN').actions
  t.truthy(historical.find(action => action.value === 'CAMPAIGN.METER_APPROVED')?.label)
  t.truthy(historical.find(action => action.value === 'CAMPAIGN.METER_REVIEW_VIEWED')?.label)
})

test('toutes les routes avec effet de bord sont auditées ou explicitement exemptées', async t => {
  const routesSource = await fs.readFile(new URL('../../routes.js', import.meta.url), 'utf8')
  const missingRoutes = extractMutationRoutes(routesSource)
    .filter(route => !EXEMPT_MUTATIONS.has(route))
    .filter(route => {
      const [method, path] = route.split(' ')
      const concretePath = path.replaceAll(/:[^/]+/g, '11111111-1111-4111-8111-111111111111')
      return !findAuditAction(method, concretePath)
    })

  t.deepEqual(missingRoutes, [])
})

test('les POST explicitement exemptés ne produisent pas de journal d’audit détaillé', t => {
  for (const route of EXEMPT_MUTATIONS) {
    const [method, path] = route.split(' ')
    t.is(findAuditAction(method, path), null)
  }
})

test('la route de détail ne capture pas les listes de déclarations', t => {
  t.is(findAuditAction('GET', '/declarations/me'), null)
  t.is(findAuditAction('GET', '/declarations/allowed-types'), null)
  t.truthy(findAuditAction('GET', '/declarations/11111111-1111-4111-8111-111111111111'))
})

test('les lectures donnant accès à des données sensibles sont auditées', t => {
  for (const path of SENSITIVE_READS) {
    t.truthy(findAuditAction('GET', path), `Route sensible non auditée : ${path}`)
  }
})

test('la mutation en masse des exploitations d’un collecteur est auditée', t => {
  const action = findAuditAction(
    'PATCH',
    '/collecteurs/11111111-1111-4111-8111-111111111111/exploitations'
  )

  t.is(action.type, 'COLLECTEUR.EXPLOITATIONS_UPDATED')
  t.is(action.target.type, 'DECLARANT')
})

test('le formulaire collecteur journalise sa cible sans recopier les champs imbriqués', t => {
  const path = '/collecteurs/me/points-prelevement/11111111-1111-4111-8111-111111111111/form'
  t.is(findAuditAction('GET', path).type, 'COLLECTOR.POINT_FORM_VIEWED')
  const action = findAuditAction('PATCH', path)
  t.is(action.type, 'COLLECTOR.POINT_FORM_UPDATED')
  t.deepEqual(action.target, {type: 'POINT', param: 'pointId'})
  t.deepEqual(action.safeBodyValueFields, [])
  t.is(findAuditAction('PATCH', path.replace('11111111-1111-4111-8111-111111111111', 'invalid')), null)
})
