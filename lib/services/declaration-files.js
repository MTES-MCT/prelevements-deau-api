// Use the original title for downloads, never the object key. Some older
// Réunion files have been uploaded again with the storage prefix in the name.
export async function withDeclarationDownload(storage, file) {
  const filename = file.filename?.replace(/^[\da-f]{8}(?:-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})?-(?=BILAN_DEAL_)/i, '')
  const url = await storage.getPresignedUrl(file.storageKey, {filename})
  return {...file, filename, url}
}
