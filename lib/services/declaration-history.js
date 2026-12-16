// History retains the identity of the dossier. Old parsing logs and snapshots may contain
// file keys, measurements and details about other establishments.
function actorIdentity(actor) {
  if (!actor) return null
  return {
    id: actor.userId ?? actor.id, userId: actor.userId, declarantType: actor.declarantType,
    socialReason: actor.socialReason, civility: actor.civility,
    firstName: actor.firstName ?? actor.user?.firstName, lastName: actor.lastName ?? actor.user?.lastName
  }
}

export function withdrawnDeclarationHistory(declaration, {includeFileNames = true} = {}) {
  const event = declaration.processingEvents?.find(event => event.status === 'WITHDRAWN')
  const files = includeFileNames && Array.isArray(event?.metadata?.files)
    ? event.metadata.files.filter(name => typeof name === 'string') : []
  return {
    id: declaration.id, code: declaration.code, type: declaration.type, declarationType: declaration.declarationType,
    dataSourceType: declaration.dataSourceType, createdAt: declaration.createdAt, withdrawnAt: declaration.withdrawnAt,
    declarantUserId: declaration.declarantUserId, createdByDeclarantUserId: declaration.createdByDeclarantUserId,
    declarant: actorIdentity(declaration.declarant), createdByDeclarant: actorIdentity(declaration.createdByDeclarant),
    verificationStatus: declaration.verificationStatus,
    processingStatus: 'WITHDRAWN', files: [], source: null, canWithdrawFile: false,
    processingEvents: event ? [{status: 'WITHDRAWN', createdAt: event.createdAt, metadata: {files}}] : []
  }
}

export function withdrawnSourceHistory(source, options) {
  return {
    id: source.id, type: source.type, status: source.status, createdAt: source.createdAt,
    declaration: withdrawnDeclarationHistory(source.declaration, options),
    metadata: {}, chunks: [], _count: {chunks: 0}
  }
}
