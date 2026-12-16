// The same eligibility rule is used by simulation, materialisation and control.
// An expired, documented acceptance still carries its original decision.
const stateKey = state => String(state ?? '').normalize('NFD').replaceAll(/\p{M}/gu, '')
  .toLowerCase().replaceAll(/[-_ ]/g, '')
const statuses = new Map([
  ['accepte', 'VERIFIE'], ['accepted', 'VERIFIE'],
  ['eninstruction', 'NON_VERIFIE'], ['enconstruction', 'A_CLARIFIER']
])

export function dnDeclarationComment(externalId, comment) {
  const number = /^80149:(\d+)$/.exec(externalId)?.[1]
  if (!number) return comment ?? `Dossier historique DN ${externalId}`
  const reference = `Dossier DN n°${number}`
  if (!comment?.trim() || comment.trim() === `Dossier historique DN ${externalId}`) return reference
  if (comment.match(/\d+/g)?.includes(number)) return comment
  return `${comment}${comment.endsWith('\n') ? '' : '\n'}${reference}`
}

export function dnDecision(record, deletion = record.payload?.sourceDeletion) {
  const {rawDossier: raw, legacy} = record.payload ?? {}
  const state = stateKey(record.sourceStatus)
  const status = statuses.get(state)
  if (raw?.archived || (!deletion && raw?.dateSuppressionParUsager) || !status || deletion?.pending) return null
  if (deletion && (deletion.reason !== 'expired' || status !== 'VERIFIE'
    || statuses.get(stateKey(deletion.state)) !== 'VERIFIE')) return null
  if (raw && (statuses.get(stateKey(raw.state)) !== status || record.externalId !== `80149:${raw.number}`)) {
    throw new Error('Dossier DN incohérent avec sa source')
  }

  const occurredAt = (status === 'VERIFIE' ? raw?.dateTraitement ?? record.payload?.dateTraitement ?? legacy?.dateTraitement
    : status === 'NON_VERIFIE' ? raw?.datePassageEnInstruction : raw?.datePassageEnConstruction) ?? null
  const matching = (raw?.traitements ?? []).filter(event => occurredAt && stateKey(event.state) === state
    && +new Date(event.dateTraitement) === +new Date(occurredAt))
  const authors = new Set(matching.map(event => event.emailAgentTraitant?.trim()).filter(Boolean))
  return {status, occurredAt, author: authors.size === 1 ? [...authors][0] : null}
}

export function deletionInventory(deleted, pending = []) {
  return new Map([...deleted, ...pending.map(entry => ({...entry, pending: true}))].map(entry => [entry.number, entry]))
}

export function archiveDisposition(record, deletion, policy) {
  if (deletion?.reason === 'user_request' || deletion?.pending || (!deletion && record.payload?.rawDossier?.dateSuppressionParUsager)) return 'ARCHIVE_ONLY_USER_REQUEST'
  const decision = dnDecision(record, deletion)
  if (!decision || (policy === 'accepted' && decision.status !== 'VERIFIE')) return 'ARCHIVE_ONLY_NON_ACCEPTED'
  return null
}
