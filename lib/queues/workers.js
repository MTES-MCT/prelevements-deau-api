import {Worker} from 'bullmq'
import * as Sentry from '@sentry/node'

import {getConnection, WORKER_JOBS} from './config.js'
import {createLogger} from '../util/logger.js'
import {processApiImport} from '../api-importer/importer.js'
import {reconstructVolumesFromIndexForPoint} from '../services/volumes-from-index.js'
import {processScheduledDeclarationNotification} from '../services/declaration-notifications.js'
import {processDataExport} from '../services/data-exports.js'
import {purgeWithdrawnFiles} from '../services/withdrawn-declaration-files.js'
import {processDeclarationReceipts} from '../services/declaration-receipt-delivery.js'
import {
  listEnabledMonitoringStationIds,
  syncMonitoringStation
} from '../services/monitoring-station-sync.js'
import {addJobSyncMonitoringStation} from './jobs.js'
import {purgeExpiredAuditEvents} from '../services/audit-events.js'
import {synchronizeSandreAlertZones} from '../services/sandre-alert-zone-sync.js'

async function scheduleMonitoringStationSync(mode) {
  const stationIds = await listEnabledMonitoringStationIds()
  await Promise.all(stationIds.map(stationId => addJobSyncMonitoringStation(stationId, mode)))
  return {mode, stationCount: stationIds.length}
}

const handlers = {
  'process-api-import': async job => processApiImport(job.data.apiImportId, createLogger(job)),
  'process-data-export': async job => processDataExport(job.data.dataExportId, createLogger(job)),
  'purge-withdrawn-declaration-files': async () => purgeWithdrawnFiles(),
  'send-declaration-receipts': async () => processDeclarationReceipts(),
  async 'reconstruct-volumes-from-index-for-point'(job) {
    const logger = createLogger(job)
    const {pointId, sourceId} = job.data
    logger.log(`Reconstruction des volumes index: pointId=${pointId}, sourceId=${sourceId}`)
    const result = await reconstructVolumesFromIndexForPoint(pointId)
    logger.log(
      `Reconstruction terminée: pointId=${pointId}, chunks=${result.chunksConsidered}, updated=${result.chunksUpdated}, created=${result.volumesCreated}`
    )
    return result
  },
  async 'declaration-notification-reminder-week'() {
    return processScheduledDeclarationNotification({
      notificationType: 'reminder',
      periodType: 'week'
    })
  },
  async 'declaration-notification-followup-week'() {
    return processScheduledDeclarationNotification({
      notificationType: 'followup',
      periodType: 'week'
    })
  },
  async 'declaration-notification-reminder-month'() {
    return processScheduledDeclarationNotification({
      notificationType: 'reminder',
      periodType: 'month'
    })
  },
  async 'declaration-notification-followup-month'() {
    return processScheduledDeclarationNotification({
      notificationType: 'followup',
      periodType: 'month'
    })
  },
  async 'sync-monitoring-station'(job) {
    return syncMonitoringStation(job.data.stationId, {
      mode: job.data.mode,
      logger: createLogger(job)
    })
  },
  async 'sync-monitoring-stations-realtime'() {
    return scheduleMonitoringStationSync('realtime')
  },
  async 'sync-monitoring-stations-daily'() {
    return scheduleMonitoringStationSync('daily')
  },
  async 'sync-monitoring-stations-full'() {
    return scheduleMonitoringStationSync('full')
  },
  async 'sync-sandre-alert-zones'(job) {
    return synchronizeSandreAlertZones({logger: createLogger(job)})
  },
  async 'purge-audit-events'(job) {
    const logger = createLogger(job)
    const result = await purgeExpiredAuditEvents()
    logger.log(`Purge du journal d’audit terminée : ${result.deletedCount} événement(s) supprimé(s), seuil ${result.cutoff}`)
    return result
  }
}

export function startWorkers() {
  const connection = getConnection()

  return WORKER_JOBS.map(({name}) => {
    const worker = new Worker(name, handlers[name], {
      connection,
      concurrency: 1
    })

    worker.on('error', err => {
      Sentry.captureException(err)
    })

    worker.on('failed', (job, err) => {
      const msg = err?.message ?? String(err)
      const stack = err?.stack ?? ''
      console.error(`[worker ${name}] Job ${job?.id} failed:`, msg, stack ? `\n${stack}` : '')
      Sentry.withScope(scope => {
        scope.setTag('queue', name)
        scope.setContext('job', {id: job?.id, name: job?.name})
        Sentry.captureException(err)
      })
    })

    return worker
  })
}
