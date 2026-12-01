import {prisma} from '../../db/prisma.js'
import createStorageClient from '../util/s3.js'

// Rows enter this outbox in the same transaction that detaches the private files.
export async function purgeWithdrawnFiles({client = prisma, storage, keys, now = new Date()} = {}) {
  const files = await client.withdrawnDeclarationFile.findMany({
    where: keys ? {storageKey: {in: keys}} : {nextAttemptAt: {lte: now}},
    orderBy: {nextAttemptAt: 'asc'}, take: 50
  })
  if (!files.length) return
  const bucket = storage ?? createStorageClient('declarations')
  // Limit concurrent requests even when a deposit contains many files.
  for (const {storageKey} of files) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await bucket.deleteObject(storageKey)
      // eslint-disable-next-line no-await-in-loop
      await client.withdrawnDeclarationFile.deleteMany({where: {storageKey}})
    } catch {
      // The S3 client reports the error. Keep the key for the next cleanup.
      // eslint-disable-next-line no-await-in-loop
      await client.withdrawnDeclarationFile.updateMany({where: {storageKey},
        data: {nextAttemptAt: new Date(now.getTime() + 300_000)}})
    }
  }
}
