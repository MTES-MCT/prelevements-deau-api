import got from 'got'
import {readFileBytes, scanFile} from './antivirus.js'

// Limite la taille décompressée même lorsque la source ne fournit pas de Content-Length.
export async function downloadFile(url) {
  return readFileBytes(got.stream(url, {timeout: {request: 120_000}}))
}

export async function downloadAndScanFile(url) {
  const buffer = await downloadFile(url)
  await scanFile(buffer)
  return buffer
}
