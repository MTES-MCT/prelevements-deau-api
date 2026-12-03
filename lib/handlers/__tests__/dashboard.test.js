import test from 'ava'

import {
  buildDashboardMapPayload,
  buildDashboardTerritoryPayload,
  buildUsageDistributionFromDashboardPoints,
  buildVolumeCharts,
  DASHBOARD_SOURCE_TYPES,
  getCompletedDashboardSourceWhere,
  getDeclarationPeriodOptions,
  getDashboardTerritoryPointData,
  buildDashboardOriginComparison,
  getRegisteredPrelevementsByUsage,
  getUsageDistribution,
  getVolumeYearOptions,
  getVolumesByUsage,
  listDashboardPoints,
  parseDashboardIncludePoints,
  parseDashboardSections,
  parseDashboardMapScope
} from '../dashboard.js'

function createUsage(id, code, label) {
  return {
    id,
    code,
    kind: 'USAGE',
    parentId: null,
    mnemonic: null,
    label,
    definition: null,
    status: null,
    color: '#000091',
    dashboardVisible: true
  }
}

function createVolumeRow({flowType, month, usage, volume}) {
  return {
    flowType,
    month,
    usageId: usage.id,
    usageCode: usage.code,
    usageMnemonic: usage.mnemonic,
    usageLabel: usage.label,
    usageColor: usage.color,
    volume
  }
}

function assertCompletedDashboardSourceSql(t, query) {
  const sql = query.strings.join(' ')
  const sourceTypeValues = query.values.filter(value =>
    DASHBOARD_SOURCE_TYPES.includes(value))
  const sourceStatusValues = query.values.filter(value =>
    ['PENDING', 'PROCESSING', 'COMPLETED', 'FAILED'].includes(value))

  t.regex(sql, /s\.type IN/)
  t.regex(sql, /::"SourceType"/)
  t.regex(sql, /s\.status =/)
  t.regex(sql, /::"SourceStatus"/)
  t.regex(query.sql, /s\.type IN \(\?::"SourceType",\?::"SourceType"\)/)
  t.regex(query.sql, /s\.status = \?::"SourceStatus"/)
  t.regex(sql, /c\."instructionStatus" <> 'REJECTED'/)
  t.deepEqual(sourceTypeValues, ['DECLARATION', 'API'])
  t.deepEqual(sourceStatusValues, ['COMPLETED'])
  t.false(query.values.includes('BATCH'))
}

const emptyRegistered = {byUsage: [], pointIds: [], missingPointIds: []}

function territoryDependencies(overrides = {}) {
  const unexpected = async () => { throw new Error('Une section non demandée ne doit pas être calculée') }
  return {
    getZoneRights: async () => [{
      zone: {id: 'zone-1', code: 'sage-1', name: 'SAGE 1', type: 'SAGE'}, permissions: []
    }],
    getPointData: unexpected,
    getPeriods: unexpected,
    getRegistered: unexpected,
    getYears: unexpected,
    getVolumes: unexpected,
    loadExploitations: unexpected,
    ...overrides
  }
}

test('les sections sont explicites, dédupliquées et restent complètes par défaut', t => {
  t.deepEqual([...parseDashboardSections()], ['context', 'metrics', 'registeredPrelevements', 'volumesByUsage'])
  t.deepEqual([...parseDashboardSections(['metrics,context', 'metrics'])], ['metrics', 'context'])
  for (const value of ['', 'metrics,', 'unknown', []]) {
    t.is(t.throws(() => parseDashboardSections(value)).statusCode, 400)
  }
})

test('context ne calcule aucun indicateur et conserve la sélection de zones accessible', async t => {
  const payload = await buildDashboardTerritoryPayload({
    user: {role: 'INSTRUCTOR'}, query: {sections: 'context', zones: 'sage-1,unknown'}
  }, territoryDependencies())
  t.deepEqual(Object.keys(payload).sort(), ['scope', 'selectedZoneCodes', 'selectedZoneId', 'unknownZoneCodes', 'zones'])
  t.is(payload.scope, 'TERRITORY')
  t.deepEqual(payload.selectedZoneCodes, ['sage-1'])
  t.deepEqual(payload.unknownZoneCodes, ['unknown'])
})

test('un changement de période ne calcule que les déclarations enregistrées', async t => {
  const calls = []
  const payload = await buildDashboardTerritoryPayload({
    user: {role: 'ADMIN'}, query: {sections: 'registeredPrelevements', periodType: 'month', period: '2024-03'}
  }, territoryDependencies({
    getPeriods: async (...args) => {
      calls.push(['periods', ...args])
      return [{value: '2024-03'}]
    },
    getRegistered: async (...args) => {
      calls.push(['registered', ...args])
      return {byUsage: [{declaredPointsCount: 1}], pointIds: ['point-1'], missingPointIds: []}
    }
  }))
  t.deepEqual(calls.map(call => call[0]), ['periods', 'registered'])
  t.deepEqual(calls[1].slice(1, 4), [['zone-1'], 'month', '2024-03'])
  t.is(payload.registeredPrelevements.selectedPeriod, '2024-03')
  t.false(Object.hasOwn(payload, 'metrics'))
  t.false(Object.hasOwn(payload, 'volumesByUsage'))
})

test('un changement année ou milieu ne calcule que les volumes', async t => {
  let volumeArguments
  const payload = await buildDashboardTerritoryPayload({
    user: {role: 'ADMIN'}, query: {sections: 'volumesByUsage', year: '2024', waterBodyTypes: 'SOUTERRAIN'}
  }, territoryDependencies({
    getYears: async () => [2024],
    getVolumes: async (...args) => {
      volumeArguments = args
      return {withdrawn: {months: []}}
    }
  }))
  t.deepEqual(volumeArguments, [['zone-1'], 2024, ['SOUTERRAIN']])
  t.is(payload.volumesByUsage.selectedYear, 2024)
  t.false(Object.hasOwn(payload, 'registeredPrelevements'))
  t.false(Object.hasOwn(payload, 'points'))
})

test('les chiffres courants commencent avant la fin de l’inventaire historique', async t => {
  const periods = Promise.withResolvers()
  const years = Promise.withResolvers()
  const startedRegistered = Promise.withResolvers()
  const startedVolumes = Promise.withResolvers()
  const pending = buildDashboardTerritoryPayload({
    user: {role: 'ADMIN'}, query: {sections: 'registeredPrelevements,volumesByUsage'}
  }, territoryDependencies({
    getPeriods: () => periods.promise,
    getYears: () => years.promise,
    getRegistered: async (_zones, _type, period) => {
      startedRegistered.resolve(period)
      return emptyRegistered
    },
    getVolumes: async (_zones, year) => {
      startedVolumes.resolve(year)
      return {}
    }
  }))
  const [period, year] = await Promise.all([startedRegistered.promise, startedVolumes.promise])
  t.is(year, new Date().getUTCFullYear())
  t.regex(period, /^\d{4}-\d{2}$/)
  periods.resolve([{value: period}])
  years.resolve([year])
  const payload = await pending
  t.is(payload.registeredPrelevements.selectedPeriod, period)
  t.is(payload.volumesByUsage.selectedYear, year)
})

test('les sélections historiques invalides ne lancent aucun calcul hors sélection normalisée', async t => {
  const calls = []
  const payload = await buildDashboardTerritoryPayload({
    user: {role: 'ADMIN'}, query: {sections: 'registeredPrelevements,volumesByUsage', period: '2001-01', year: '2001'}
  }, territoryDependencies({
    getPeriods: async () => [],
    getYears: async () => [],
    getRegistered: async (_zones, _type, period) => { calls.push(['period', period]); return emptyRegistered },
    getVolumes: async (_zones, year) => { calls.push(['year', year]); return {} }
  }))
  t.is(calls.length, 2)
  t.false(calls.some(([, value]) => value === '2001-01' || value === 2001))
  t.is(payload.volumesByUsage.selectedYear, new Date().getUTCFullYear())
})

for (const [query, expectedIncludePoints] of [[{}, true], [{sections: 'metrics'}, false], [{sections: 'metrics', includePoints: 'true'}, true]]) {
  test(`le contrat des points reste compatible pour ${JSON.stringify(query)}`, async t => {
    let includePoints
    const payload = await buildDashboardTerritoryPayload({user: {role: 'ADMIN'}, query}, territoryDependencies({
      getPointData: async options => {
        includePoints = options.includePoints
        return {points: [], activityPoints: null, totalPoints: 3, usageDistribution: []}
      },
      getPeriods: async () => [], getRegistered: async () => emptyRegistered,
      getYears: async () => [], getVolumes: async () => ({})
    }))
    t.is(includePoints, expectedIncludePoints)
    t.is(payload.metrics.totalPoints, 3)
    if (query.sections === undefined) {
      t.true(Object.hasOwn(payload, 'registeredPrelevements'))
      t.true(Object.hasOwn(payload, 'volumesByUsage'))
    }
  })
}

for (const role of ['ADMIN', 'DECLARANT']) {
  test(`les métriques et les prélèvements déclarés conservent leurs périmètres pour ${role}`, async t => {
    const loads = []
    await buildDashboardTerritoryPayload({user: {id: 'user-1', role}, query: {
      sections: 'metrics,registeredPrelevements', includePoints: false
    }}, territoryDependencies({
      loadExploitations: async (_ids, options) => {
        loads.push([options.declarantUserIds, options.flowType])
        return []
      },
      getPointData: async (options, dependencies) => ({
        points: [], activityPoints: null, totalPoints: 0,
        usageDistribution: await dependencies.getDistribution(options.zoneIds, {declarantUserIds: options.declarantUserIds})
      }),
      getPeriods: async () => [],
      getRegistered: async (ids, _type, _period, options) => {
        await options.loadExploitations(ids, {...options, flowType: 'PRELEVEMENT'})
        return emptyRegistered
      }
    }))
    t.deepEqual(loads, [[role === 'ADMIN' ? null : ['user-1'], undefined], [null, 'PRELEVEMENT']])
  })
}

test('le tableau de bord accepte uniquement les déclarations et télérelèves terminées', t => {
  t.deepEqual(DASHBOARD_SOURCE_TYPES, ['DECLARATION', 'API'])
  t.deepEqual(getCompletedDashboardSourceWhere(), {
    type: {
      in: ['DECLARATION', 'API']
    },
    status: 'COMPLETED'
  })
})

test('getDeclarationPeriodOptions inclut les télérelèves valides et exclut les chunks rejetés', async t => {
  let query
  const client = {
    async $queryRaw(options) {
      query = options
      return [{key: '2025-07'}]
    }
  }

  const options = await getDeclarationPeriodOptions(['zone-1'], 'month', {
    client,
    declarantUserIds: ['actor-1']
  })

  assertCompletedDashboardSourceSql(t, query)
  t.regex(query.sql, /d\."declarantUserId" IN/)
  t.regex(query.sql, /d\."createdByDeclarantUserId" IN/)
  t.regex(query.sql, /c\."preleveurUserId" IN/)
  t.regex(query.sql, /c\."submittedByDeclarantUserId" IN/)
  t.regex(query.sql, /c\."collecteurUserId" IN/)
  t.is(query.values.filter(value => value === 'actor-1').length, 5)
  t.true(options.some(option => option.value === '2025-07'))
})

test('getRegisteredPrelevementsByUsage déduplique un point déclaré plusieurs fois', async t => {
  const irrigation = createUsage('irrigation', '2', 'Irrigation')
  const client = {
    declarantPointPrelevement: {
      async findMany() {
        return [
          {pointPrelevementId: 'point-1', usageId: irrigation.id, secondaryUsageLinks: []},
          {pointPrelevementId: 'point-2', usageId: irrigation.id, secondaryUsageLinks: []}
        ]
      }
    },
    async $queryRaw(query) {
      assertCompletedDashboardSourceSql(t, query)
      t.true(query.values.includes('zone-1'))
      t.regex(query.sql, /v\."chunkId" = c\.id/)
      t.regex(query.sql, /LIMIT 1/)
      return [{pointPrelevementId: 'point-1', usageId: irrigation.id},
        {pointPrelevementId: 'point-1', usageId: irrigation.id}]
    },
    sandreWaterUse: {async findMany(query) {
      t.deepEqual(query, {where: {id: {in: [irrigation.id]}}, include: {parent: true}})
      return [irrigation]
    }}
  }

  const rows = await getRegisteredPrelevementsByUsage(
    ['zone-1'],
    'month',
    '2026-08',
    {client}
  )

  t.like(rows[0], {
    declaredPointsCount: 1,
    missingPointsCount: 1,
    totalPointsCount: 2
  })
})

test('getRegisteredPrelevementsByUsage inclut un usage secondaire sans dupliquer les points', async t => {
  const irrigation = createUsage('irrigation', '2', 'Irrigation')
  const industry = createUsage('industry', '4', 'Industrie')
  let exploitationQuery
  const client = {
    declarantPointPrelevement: {
      async findMany(query) {
        exploitationQuery = query
        return [{
          pointPrelevementId: 'point-1',
          usageId: irrigation.id,
          secondaryUsageLinks: [{usageId: industry.id}, {usageId: industry.id}]
        }]
      }
    },
    async $queryRaw() {return []},
    sandreWaterUse: {async findMany(query) {
      t.deepEqual(query.where.id.in, [irrigation.id, industry.id])
      return [irrigation, industry]
    }}
  }

  const rows = await getRegisteredPrelevementsByUsage(
    ['zone-1'],
    'month',
    '2026-08',
    {client}
  )
  const rowsByUsageId = new Map(rows.map(row => [row.usage.id, row]))

  t.false(Object.hasOwn(exploitationQuery.where, 'usageId'))
  t.is(exploitationQuery.where.pointPrelevement.flowType, 'PRELEVEMENT')
  t.truthy(exploitationQuery.select.secondaryUsageLinks)
  t.is(rowsByUsageId.get(irrigation.id).totalPointsCount, 1)
  t.is(rowsByUsageId.get(industry.id).totalPointsCount, 1)
})

test('getVolumeYearOptions applique la politique de sources aux années', async t => {
  let query
  const client = {
    async $queryRaw(value) {
      query = value
      return [{year: 2024}]
    }
  }

  const years = await getVolumeYearOptions(['zone-1'], null, {client})

  assertCompletedDashboardSourceSql(t, query)
  t.true(years.includes(2024))
})

test('getVolumesByUsage agrège les volumes des sources éligibles', async t => {
  const irrigation = createUsage('irrigation', '2', 'Irrigation')
  let query
  let expectedUsageQuery
  const client = {
    async $queryRaw(value) {
      query = value
      return [createVolumeRow({
        flowType: 'PRELEVEMENT',
        month: 7,
        usage: irrigation,
        volume: 125
      })]
    },
    declarantPointPrelevement: {
      async findMany(options) {
        expectedUsageQuery = options
        return []
      }
    }
  }

  const charts = await getVolumesByUsage(['zone-1'], 2026, null, {client})

  assertCompletedDashboardSourceSql(t, query)
  t.false(Object.hasOwn(expectedUsageQuery.where, 'usageId'))
  t.like(charts.withdrawn.usages[0], {
    usage: irrigation,
    total: 125,
    hasData: true
  })
})

test('getUsageDistribution ne filtre pas un usage principal obligatoire contre null', async t => {
  let exploitationQuery
  const client = {
    declarantPointPrelevement: {
      async findMany(options) {
        exploitationQuery = options
        return []
      }
    }
  }

  const distribution = await getUsageDistribution(['zone-1'], {client})

  t.deepEqual(distribution, [])
  t.false(Object.hasOwn(exploitationQuery.where, 'usageId'))
  t.true(exploitationQuery.select.pointPrelevementId)
})

for (const declarantUserIds of [null, ['declarant-1']]) {
  test(`getUsageDistribution conserve le périmètre ${declarantUserIds ? 'du déclarant' : 'territorial'}`, async t => {
    let exploitationQuery
    const client = {
      declarantPointPrelevement: {
        async findMany(options) {
          exploitationQuery = options
          return []
        }
      }
    }

    await getUsageDistribution(['zone-1', 'zone-2'], {client, declarantUserIds})

    t.deepEqual(exploitationQuery.where, {
      ...(declarantUserIds
        ? {
          declarantUserId: {in: declarantUserIds},
          declarant: {user: {deletedAt: null}}
        }
        : {
          declarant: {
            declarantRole: 'PRELEVEUR',
            user: {deletedAt: null}
          }
        }),
      pointPrelevement: {
        deletedAt: null,
        zones: {some: {zoneId: {in: ['zone-1', 'zone-2']}}}
      }
    })
    t.true(exploitationQuery.select.pointPrelevementId)
    t.true(exploitationQuery.select.usageId)
    t.deepEqual(exploitationQuery.select.secondaryUsageLinks.orderBy, {usageId: 'asc'})
  })
}

test('getUsageDistribution sans zone ne charge aucune exploitation', async t => {
  const distribution = await getUsageDistribution([], {
    client: {
      declarantPointPrelevement: {
        async findMany() {
          throw new Error('Aucune exploitation ne doit être chargée sans zone')
        }
      }
    }
  })

  t.deepEqual(distribution, [])
})

test('buildVolumeCharts conserve les usages attendus sans volume dans la légende', t => {
  const irrigation = createUsage('irrigation', '2', 'Irrigation')
  const industry = createUsage('industry', '4', 'Industrie')
  const drinkingWater = createUsage('drinking-water', '1', 'Alimentation en eau potable')
  const sanitation = createUsage('sanitation', '6', 'Assainissement')
  const charts = buildVolumeCharts([
    createVolumeRow({
      flowType: 'PRELEVEMENT',
      month: 3,
      usage: irrigation,
      volume: 125
    }),
    createVolumeRow({
      flowType: 'PRELEVEMENT',
      month: 4,
      usage: drinkingWater,
      volume: 0
    })
  ], 2026, [
    {flowType: 'PRELEVEMENT', usage: irrigation},
    {flowType: 'PRELEVEMENT', usage: industry},
    {flowType: 'REJET', usage: sanitation}
  ])

  const withdrawnUsages = new Map(
    charts.withdrawn.usages.map(item => [item.usage.id, item])
  )

  t.like(withdrawnUsages.get(irrigation.id), {
    total: 125,
    hasData: true
  })
  t.like(withdrawnUsages.get(industry.id), {
    total: 0,
    hasData: false
  })
  t.like(withdrawnUsages.get(drinkingWater.id), {
    total: 0,
    hasData: false
  })
  t.like(charts.discharged.usages[0], {
    usage: sanitation,
    total: 0,
    hasData: false
  })
  t.deepEqual(charts.withdrawn.months[2].usages, [{
    usage: irrigation,
    volume: 125,
    percentage: 100
  }])
})

test('parseDashboardIncludePoints conserve le payload historique par défaut', t => {
  t.true(parseDashboardIncludePoints())
  t.true(parseDashboardIncludePoints('true'))
  t.false(parseDashboardIncludePoints('false'))

  const error = t.throws(() => parseDashboardIncludePoints('non'))
  t.is(error.statusCode, 400)
})

test('parseDashboardMapScope valide les deux cartes disponibles', t => {
  t.is(parseDashboardMapScope(), 'territory')
  t.is(parseDashboardMapScope('territory'), 'territory')
  t.is(parseDashboardMapScope('activity'), 'activity')

  const error = t.throws(() => parseDashboardMapScope('all'))
  t.is(error.statusCode, 400)
})

test('la distribution compte un PP une fois par usage malgré plusieurs exploitations', t => {
  const irrigation = createUsage('irrigation', '2', 'Irrigation')
  const industry = createUsage('industry', '4', 'Industrie')
  const distribution = buildUsageDistributionFromDashboardPoints([
    {
      id: 'point-1',
      declarants: [
        {
          usage: irrigation,
          secondaryUsageLinks: [{usage: industry}, {usage: industry}]
        },
        {usage: irrigation, secondaryUsageLinks: []}
      ]
    }
  ])

  t.deepEqual(distribution.map(item => [item.usage.id, item.count]), [
    ['irrigation', 1],
    ['industry', 1]
  ])
})

test('les deux parcours comptent les mêmes PP distincts par usage parent, y compris les exploitations terminées', async t => {
  const irrigation = createUsage('irrigation', '2', 'Irrigation')
  const industry = createUsage('industry', '4', 'Industrie')
  const irrigationChild = {
    ...createUsage('irrigation-child', '2.1', 'Sous-usage irrigation'),
    kind: 'SUB_USAGE',
    parentId: irrigation.id,
    parent: irrigation
  }
  const hidden = {...createUsage('hidden', '9', 'Usage masqué'), dashboardVisible: false}
  const hiddenChild = {
    ...createUsage('hidden-child', '9.1', 'Sous-usage masqué'),
    kind: 'SUB_USAGE',
    parentId: hidden.id,
    parent: hidden
  }
  const points = [
    {
      id: 'point-1',
      declarants: [
        {
          status: 'EN_ACTIVITE',
          usage: irrigation,
          secondaryUsageLinks: [
            {usage: irrigation}, {usage: irrigationChild},
            {usage: industry}, {usage: industry}, {usage: hidden}
          ]
        },
        {status: 'TERMINEE', usage: irrigationChild, secondaryUsageLinks: [{usage: industry}]}
      ]
    },
    {
      id: 'point-2',
      declarants: [{status: 'TERMINEE', usage: industry, secondaryUsageLinks: []}]
    },
    {
      id: 'point-3',
      declarants: [
        {status: 'TERMINEE', usage: irrigationChild, secondaryUsageLinks: [{usage: irrigation}]}
      ]
    },
    {id: 'point-4', declarants: [{usage: hiddenChild, secondaryUsageLinks: [{usage: hidden}]}]},
    {id: 'point-5', declarants: []}
  ]
  const expectedDistribution = [{usage: irrigation, count: 2}, {usage: industry, count: 2}]
  const exploitations = points.flatMap(point =>
    point.declarants.map(exploitation => ({...exploitation, pointPrelevementId: point.id})))
  const client = {
    declarantPointPrelevement: {
      async findMany(query) {
        t.false(Object.hasOwn(query.where, 'status'))
        t.true(query.select.pointPrelevementId)
        return exploitations.map(row => ({
          pointPrelevementId: row.pointPrelevementId, usageId: row.usage.id,
          secondaryUsageLinks: row.secondaryUsageLinks.map(link => ({usageId: link.usage.id}))
        }))
      }
    },
    sandreWaterUse: {async findMany(query) {
      t.deepEqual(query.include, {parent: true})
      t.is(new Set(query.where.id.in).size, 5)
      return [irrigation, irrigationChild, industry, hidden, hiddenChild]
    }}
  }
  const dependencies = {
    async countPoints() {
      return points.length
    },
    async getDistribution(zoneIds, options) {
      return getUsageDistribution(zoneIds, {...options, client})
    },
    async loadPointCorpus() {
      return {points, coordinatesById: new Map()}
    }
  }
  const withPoints = await getDashboardTerritoryPointData({
    zoneIds: ['zone-1'],
    declarantUserIds: null,
    includePoints: true,
    shouldLoadActivityPoints: false
  }, dependencies)
  const withoutPoints = await getDashboardTerritoryPointData({
    zoneIds: ['zone-1'],
    declarantUserIds: null,
    includePoints: false,
    shouldLoadActivityPoints: false
  }, dependencies)

  t.deepEqual(buildUsageDistributionFromDashboardPoints(points), expectedDistribution)
  t.deepEqual(withPoints.usageDistribution, expectedDistribution)
  t.deepEqual(withoutPoints.usageDistribution, expectedDistribution)
  t.is(withPoints.totalPoints, 5)
  t.is(withoutPoints.totalPoints, 5)
  t.is(withPoints.points.length, 5)
  t.deepEqual(withoutPoints.points, [])
})

test('le corpus cartographique conserve les filtres de zones et de déclarant sans exclure les exploitations terminées', async t => {
  let pointQuery
  const points = await listDashboardPoints(['zone-1'], {
    declarantUserIds: ['declarant-1'],
    client: {
      pointPrelevement: {
        async findMany(query) {
          pointQuery = query
          return []
        }
      }
    },
    async getCoordinatesByPointIds(pointIds) {
      t.deepEqual(pointIds, [])
      return new Map()
    }
  })

  t.deepEqual(points, [])
  t.deepEqual(pointQuery.where, {
    deletedAt: null,
    declarants: {some: {declarantUserId: {in: ['declarant-1']}}},
    zones: {some: {zoneId: {in: ['zone-1']}}}
  })
  t.deepEqual(pointQuery.select.declarants.where, {
    declarantUserId: {in: ['declarant-1']},
    declarant: {user: {deletedAt: null}}
  })
  t.true(pointQuery.select.id)
})

test('includePoints=false calcule les métriques sans charger les cartes', async t => {
  const usageDistribution = [{usage: createUsage('irrigation', '2', 'Irrigation'), count: 3}]
  const pointData = await getDashboardTerritoryPointData({
    declarantUserIds: ['declarant-1'],
    includePoints: false,
    shouldLoadActivityPoints: true,
    zoneIds: ['zone-1']
  }, {
    async countPoints(zoneIds, options) {
      t.deepEqual(zoneIds, ['zone-1'])
      t.deepEqual(options, {declarantUserIds: ['declarant-1']})
      return 12
    },
    async getDistribution(zoneIds, options) {
      t.deepEqual(zoneIds, ['zone-1'])
      t.deepEqual(options, {declarantUserIds: ['declarant-1']})
      return usageDistribution
    },
    async listPoints() {
      throw new Error('La carte activité ne doit pas être chargée')
    },
    async loadPointCorpus() {
      throw new Error('Le corpus cartographique ne doit pas être chargé')
    }
  })

  t.deepEqual(pointData, {
    activityPoints: [],
    points: [],
    totalPoints: 12,
    usageDistribution
  })
})

test('includePoints=true réutilise le corpus territoire pour les points et les usages', async t => {
  const irrigation = createUsage('irrigation', '2', 'Irrigation')
  const coordinates = {type: 'Point', coordinates: [2.3, 48.8]}
  let corpusLoads = 0
  const pointData = await getDashboardTerritoryPointData({
    declarantUserIds: ['declarant-1'],
    includePoints: true,
    shouldLoadActivityPoints: true,
    zoneIds: ['zone-1']
  }, {
    async listPoints(zoneIds, options) {
      t.deepEqual(zoneIds, [])
      t.deepEqual(options, {
        declarantUserIds: ['declarant-1'],
        requireZoneFilter: false
      })
      return [{id: 'activity-point'}]
    },
    async loadPointCorpus(zoneIds, options) {
      corpusLoads++
      t.deepEqual(zoneIds, ['zone-1'])
      t.deepEqual(options, {declarantUserIds: ['declarant-1']})

      return {
        coordinatesById: new Map([['territory-point', coordinates]]),
        points: [{
          id: 'territory-point',
          name: 'Point territoire',
          usageName: null,
          flowType: 'PRELEVEMENT',
          nature: 'NAPPE',
          withdrawalType: 'SOUTERRAIN',
          declarants: [{
            declarantUserId: 'declarant-1',
            usage: irrigation,
            secondaryUsageLinks: []
          }]
        }]
      }
    }
  })

  t.is(corpusLoads, 1)
  t.deepEqual(pointData, {
    activityPoints: [{id: 'activity-point'}],
    points: [{
      id: 'territory-point',
      name: 'Point territoire',
      usageName: null,
      flowType: 'PRELEVEMENT',
      nature: 'NAPPE',
      withdrawalType: 'SOUTERRAIN',
      coordinates,
      usages: [irrigation]
    }],
    totalPoints: 1,
    usageDistribution: [{usage: irrigation, count: 1}]
  })
})

test('la carte territory applique la sélection de zones accessible', async t => {
  const territoryPoints = [{id: 'point-1'}]
  let listOptions
  const payload = await buildDashboardMapPayload({
    requestedZoneCodes: 'Z1,INCONNUE',
    scope: 'territory',
    user: {id: 'instructor-1', role: 'INSTRUCTOR'}
  }, {
    async listPoints(zoneIds, options) {
      t.deepEqual(zoneIds, ['zone-1'])
      listOptions = options
      return territoryPoints
    },
    async resolveZoneSelection(user, requestedZoneCodes) {
      t.is(user.id, 'instructor-1')
      t.is(requestedZoneCodes, 'Z1,INCONNUE')

      return {
        declarantUserIds: null,
        requestedZoneCodes: ['Z1', 'INCONNUE'],
        selectedZones: [{
          id: 'zone-1',
          code: 'Z1',
          permissions: [
            'zone.dashboard.read',
            'exploitation.list',
            'declarant.list',
            'pp.detail.read'
          ]
        }],
        accessibleZones: [
          {
            id: 'zone-1',
            code: 'Z1',
            permissions: [
              'zone.dashboard.read',
              'exploitation.list',
              'declarant.list',
              'pp.detail.read'
            ]
          },
          {id: 'zone-2', code: 'Z2', permissions: []}
        ]
      }
    }
  })

  t.deepEqual(listOptions, {collecteurUserId: null, declarantUserIds: null})
  t.deepEqual(payload, {
    scope: 'territory',
    selectedZoneId: 'zone-1',
    selectedZoneCodes: ['Z1'],
    unknownZoneCodes: ['INCONNUE'],
    capabilities: {readPointActors: true, readPointDetails: true},
    points: territoryPoints
  })
})

test('la carte activity retourne uniquement les points du déclarant', async t => {
  const activityPoints = [{id: 'point-activity'}]
  const payload = await buildDashboardMapPayload({
    requestedZoneCodes: 'IGNOREE',
    scope: 'activity',
    user: {
      id: 'declarant-1',
      role: 'DECLARANT',
      declarant: {declarantRole: 'PRELEVEUR'}
    }
  }, {
    async listPoints(zoneIds, options) {
      t.deepEqual(zoneIds, [])
      t.deepEqual(options, {
        collecteurUserId: null,
        declarantUserIds: ['declarant-1'],
        requireZoneFilter: false
      })
      return activityPoints
    }
  })

  t.deepEqual(payload, {
    scope: 'activity',
    selectedZoneId: null,
    selectedZoneCodes: [],
    unknownZoneCodes: [],
    capabilities: {readPointActors: true, readPointDetails: true},
    points: activityPoints
  })
})

test('la carte activity reste interdite aux comptes territoriaux', async t => {
  const error = await t.throwsAsync(() => buildDashboardMapPayload({
    scope: 'activity',
    user: {id: 'instructor-1', role: 'INSTRUCTOR'}
  }))

  t.is(error.statusCode, 403)
})

test('les graphiques par origine utilisent les zones autorisées et le format des barres inclut les zéros observés', async t => {
  const usage = createUsage('u1', '2A', 'Aspersion')
  const absent = createUsage('u2', '2B', 'Gravitaire')
  for (const user of [{role: 'INSTRUCTOR', id: 'agent'}, {role: 'DECLARANT', id: 'declarant', declarant: {declarantRole: 'PRELEVEUR'}}]) {
    // eslint-disable-next-line no-await-in-loop
    const result = await buildDashboardTerritoryPayload({user, query: {sections: 'volumesByUsage', origin: 'auto', flowType: 'REJET'}}, territoryDependencies({
      getOriginVolumes: async (ids, {origin, flowType}) => {
        t.deepEqual(ids, ['zone-1'])
        t.deepEqual([origin, flowType], ['auto', 'REJET'])
        return {selectedYear: 2024, yearOptions: [2024], selectedOrigin: 'DRAIN', flowType,
          originOptions: [], byOrigin: [], usageRows: [createVolumeRow({usage, flowType, month: 1, volume: 0})]}
      },
      getExpectedUsages: async (ids, year, milieu, options) => {
        t.deepEqual([ids, year, milieu, options], [['zone-1'], 2024, null, {origin: 'DRAIN', flowType: 'REJET'}])
        return [{flowType: 'REJET', usage: absent}]
      }
    }))
    const chart = result.volumesByUsage.charts.discharged
    t.deepEqual(chart.usages.map(u => [u.usage.code, u.hasData]), [['2A', true], ['2B', false]])
    t.deepEqual(chart.months[0].usages.map(u => u.volume), [0])
    t.is(chart.months[1].usages.length, 0)
    t.false(Object.hasOwn(result, 'points'))
  }
})

test('un résultat territorial partagé respecte les filtres et un retrait de droits entre deux vues', async t => {
  const zoneId = '74655cf7-d46d-4d5b-9720-5b7b938aae23'
  const agent = {role: 'INSTRUCTOR', id: 'agent'}
  const declarant = {role: 'DECLARANT', id: 'preleveur', declarant: {declarantRole: 'PRELEVEUR'}}
  let authorized = true
  let checks = 0
  let reads = 0
  const entries = new Map()
  const view = (user, flowType) => buildDashboardTerritoryPayload({user, query: {zoneId, sections: 'volumesByUsage', origin: 'auto', flowType}}, territoryDependencies({
    getZoneRights: async () => {
      checks++
      return authorized ? [{zone: {id: zoneId, name: 'Dropt', type: 'SAGE', code: 'dropt'}, permissions: []}] : []
    },
    readStatistics: (key, load) => {
      if (!entries.has(key)) entries.set(key, load())
      return entries.get(key)
    },
    getOriginVolumes: async (_ids, {flowType}) => {
      reads++
      return {selectedYear: null, selectedOrigin: null, flowType, usageRows: []}
    }
  }))
  t.is((await view(agent, 'PRELEVEMENT')).scope, 'TERRITORY')
  t.is((await view(declarant, 'PRELEVEMENT')).scope, 'DECLARANT')
  t.is(reads, 1)
  t.is((await view(agent, 'REJET')).volumesByUsage.flowType, 'REJET')
  authorized = false
  const error = await t.throwsAsync(view(agent, 'PRELEVEMENT'))
  t.is(error.statusCode, 403)
  t.is(checks, 4)
  t.is(reads, 2)
})

test('changer de mois conserve la liste des périodes et recalcule les chiffres du mois choisi', async t => {
  const entries = new Map()
  let periodReads = 0
  const requested = []
  const deps = territoryDependencies({
    readStatistics: (key, load) => {
      if (!entries.has(key)) entries.set(key, load())
      return entries.get(key)
    },
    getPeriods: async () => {
      periodReads++
      return [{value: '2024-02'}, {value: '2024-01'}]
    },
    getRegistered: async (_ids, _type, period) => { requested.push(period); return emptyRegistered }
  })
  const load = period => buildDashboardTerritoryPayload({user: {role: 'ADMIN'}, query: {sections: 'registeredPrelevements', period}}, deps)
  t.is((await load('2024-01')).registeredPrelevements.selectedPeriod, '2024-01')
  t.is((await load('2024-02')).registeredPrelevements.selectedPeriod, '2024-02')
  t.is((await load('2024-01')).registeredPrelevements.selectedPeriod, '2024-01')
  t.deepEqual(requested, ['2024-01', '2024-02'])
  t.is(periodReads, 1)
})

test('les courbes par territoire contrôlent le type et les droits avant toute lecture de volumes', async t => {
  const gov = {role: 'INSTRUCTOR', id: 'agent'}
  let authorized = true
  let type = 'REGION'
  const deps = {
    resolveSelection: async (user, zones, {requestedZoneId}) => {
      t.is(user, gov)
      t.is(zones, undefined)
      t.is(requestedZoneId, 'chosen')
      if (!authorized) throw Object.assign(new Error('Accès retiré'), {statusCode: 403})
      return {selectedZones: [{id: 'chosen', type}]}
    },
    getVolumes: async (ids, options) => {
      t.deepEqual(ids, ['chosen'])
      t.deepEqual(options, {origin: 'auto', year: '2025', flowType: 'REJET'})
      return {selectedYear: 2026, originOptions: [{code: 'DRAIN'}], byOrigin: [{code: 'DRAIN'}]}
    }
  }
  const load = () => buildDashboardOriginComparison(gov, {zoneId: 'chosen', year: '2025', flowType: 'REJET'}, deps)
  t.is((await t.throwsAsync(load())).statusCode, 403)
  type = 'PTGE'
  t.deepEqual(await load(), {zoneId: 'chosen', selectedYear: null, originOptions: [{code: 'DRAIN'}], byOrigin: []})
  authorized = false
  t.is((await t.throwsAsync(load())).statusCode, 403)
})
