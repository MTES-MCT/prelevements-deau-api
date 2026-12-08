#!/usr/bin/env node
import './lib/config/env.js'
import './instrument.js'

import process from 'node:process'

import * as Sentry from '@sentry/node'
import express from 'express'
import morgan from 'morgan'
import cors from 'cors'

import errorHandler from './lib/util/error-handler.js'
import routes from './lib/routes.js'
import {createBullBoardRouter} from './lib/queues/board.js'
import {validateEmailConfig} from './lib/util/email.js'
import {requestPerformanceMiddleware} from './lib/util/request-performance.js'
import {createResponseCompressionMiddleware} from './lib/util/response-compression.js'
import {validateAuditContextConfig} from './lib/audit/context.js'
import {auditMiddleware} from './lib/audit/middleware.js'
import {searchCacheInvalidationMiddleware} from './lib/services/search-corpus-cache.js'
import {warnInvalidSearchCacheConfiguration, closeDedicatedSearchCacheRedis} from './lib/services/search-cache-config.js'
import {createWorkerShutdown} from './lib/queues/shutdown.js'
import {closeQueues} from './lib/queues/config.js'
import {closeRedis as closeQueueRedis} from './lib/queues/redis.js'
import {prisma} from './db/prisma.js'
import {validateAuthConfig} from './lib/config/auth.js'
import {validateSessionTokenConfig} from './lib/models/session-token.js'

Sentry.setTag('service', process.env.SENTRY_SERVICE?.trim() || 'api')

// Validate configuration
validateAuthConfig()
validateSessionTokenConfig()
validateEmailConfig()
validateAuditContextConfig()
warnInvalidSearchCacheConfiguration()

const PORT = process.env.PORT || 5000
const DEV = process.env.NODE_ENV !== 'production'
const JSON_BODY_LIMIT = process.env.JSON_BODY_LIMIT || '50mb'

const app = express()

// Trust proxy (for req.ip behind a proxy/load balancer)
if (!DEV) {
  app.set('trust proxy', 1)
}

app.use(requestPerformanceMiddleware)
app.use(createResponseCompressionMiddleware())

// Enable CORS
app.use(cors({
  origin: true,
  maxAge: 600,
  exposedHeaders: ['Server-Timing', 'X-Request-Id']
}))

// Enable morgan logger (dev only)
if (DEV) {
  app.use(morgan('dev'))
}

app.use(auditMiddleware)
app.use(searchCacheInvalidationMiddleware)

// Setup JSON parsing
app.use(['/service-accounts/territorial-imports/ingestions', '/api/service-accounts/territorial-imports/ingestions'], express.json({limit: '8mb'}))
app.use(express.json({limit: JSON_BODY_LIMIT}))

// Ensure body is always an object
app.use((req, res, next) => {
  req.body ||= {}
  next()
})

// Setup BullBoard (monitoring des queues)
if (process.env.BULLBOARD_PASSWORD) {
  const basePath = '/admin/queues'
  const {router} = createBullBoardRouter(basePath, process.env.BULLBOARD_PASSWORD)
  app.use(basePath, router)
  console.log(`📊 BullBoard disponible sur ${basePath}`)
} else if (process.env.NODE_ENV !== 'test') {
  console.warn('⚠️  BullBoard désactivé : variable BULLBOARD_PASSWORD non définie')
}

app.use('/', routes)
app.use('/api', routes) // Deprecated

Sentry.setupExpressErrorHandler(app)

// Register error handler
app.use(errorHandler)

// Start listening
const server = app.listen(PORT, process.env.API_BIND_HOST || undefined, () => {
  console.log(`Start listening on port ${PORT}`)
})

const shutdown = createWorkerShutdown({
  workers: [],
  async stopAccepting() {
    await new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve())
      server.closeIdleConnections()
    })
  },
  closeQueues,
  async closeRedis() {
    closeDedicatedSearchCacheRedis()
    await closeQueueRedis()
  },
  async closeDatabase() {
    await prisma.$disconnect()
    await globalThis.pgPool?.end()
  },
  flushTelemetry: () => Sentry.flush(2000)
})

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    shutdown().catch(error => {
      console.error('Arrêt de l’API impossible:', error)
      process.exitCode = 1
    })
  })
}
