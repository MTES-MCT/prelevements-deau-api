import {match} from 'path-to-regexp'

/* eslint-disable max-params -- Les entrées restent volontairement lisibles sur une ligne. */

const UUID_PATTERN = /^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i

export const AUDIT_ACTION_CATEGORIES = Object.freeze({
  AUTHENTICATION: 'Authentification',
  ACCOUNT: 'Compte utilisateur',
  IMPERSONATION: 'Impersonation',
  DECLARATION: 'Déclarations',
  CAMPAIGN: 'Campagnes de collecte',
  DATA_INGESTION: 'Ingestion de données',
  EXPORT: 'Exports et téléchargements',
  POINT: 'Points de prélèvement',
  EXPLOITATION: 'Exploitations',
  DECLARANT: 'Déclarants',
  ZONE: 'Zones et droits',
  DOCUMENT: 'Documents et règles',
  SERVICE_ACCOUNT: 'Comptes de service',
  NOTIFICATION: 'Notifications',
  CONFIGURATION: 'Configuration',
  AUDIT: 'Journal de sécurité'
})

function action(method, path, type, category, label, options = {}) {
  return {
    method,
    path,
    type,
    category,
    categoryLabel: AUDIT_ACTION_CATEGORIES[category],
    label,
    ...options
  }
}

function campaignAction(method, path, type, label, options = {}) {
  return action(method, path, type, 'CAMPAIGN', label, {
    // Record the operation and resource ids, never questionnaire contents,
    // free-text names, contact details or raw query filters.
    safeBodyFields: ['name', 'type', 'opensOn', 'closesOn', 'collecteurUserId', 'exploitationIds', 'sourceId',
      'data', 'revision', 'allocations', 'confirmHistorical', 'expectedHash', 'canonicalResponseId'],
    safeBodyValueFields: [],
    target: {type: 'COLLECTION_CAMPAIGN', param: 'campaignId', captureLabel: false},
    ...options
  })
}

export const AUDIT_ACTIONS = Object.freeze([
  action('POST', '/auth/request', 'AUTH.LOGIN_LINK_REQUESTED', 'AUTHENTICATION', 'Demande de lien de connexion'),
  action('POST', '/auth/resend', 'AUTH.LOGIN_LINK_RESEND_REQUESTED', 'AUTHENTICATION', 'Demande de renvoi du lien de connexion'),
  action('POST', '/auth/verify', 'AUTH.LOGIN_VERIFIED', 'AUTHENTICATION', 'Connexion avec un lien sécurisé'),
  action('POST', '/auth/preleveurs/select', 'AUTH.PRELEVEUR_SELECTED', 'AUTHENTICATION', 'Sélection d’une fiche de préleveur', {
    target: {type: 'DECLARANT', body: 'preleveurId'}, safeBodyFields: ['preleveurId'], safeBodyValueFields: ['preleveurId']
  }),
  action('POST', '/auth/password', 'AUTH.PASSWORD_LOGIN_VERIFIED', 'AUTHENTICATION', 'Connexion avec un mot de passe'),
  action('POST', '/auth/password/activate', 'AUTH.PASSWORD_ACTIVATED', 'AUTHENTICATION', 'Activation d’un mot de passe'),
  action('POST', '/auth/password/change', 'AUTH.PASSWORD_CHANGED', 'AUTHENTICATION', 'Modification du mot de passe'),
  action('POST', '/auth/email-verifications/confirm', 'ACCOUNT.EMAIL_VERIFICATION_CONFIRMED', 'ACCOUNT', 'Validation d’une nouvelle adresse email'),
  action('POST', '/auth/logout', 'AUTH.LOGOUT', 'AUTHENTICATION', 'Déconnexion'),
  action('POST', '/service-accounts/token', 'AUTH.SERVICE_ACCOUNT_TOKEN_CREATED', 'AUTHENTICATION', 'Authentification d’un compte de service'),
  action('GET', '/admin/password-accesses', 'AUTH.PASSWORD_ACCESSES_VIEWED', 'AUTHENTICATION', 'Consultation des accès par mot de passe'),
  action('POST', '/admin/password-accesses', 'AUTH.PASSWORD_ACTIVATION_ISSUED', 'AUTHENTICATION', 'Création d’un lien d’activation de mot de passe', {
    subject: {body: 'userId'},
    target: {type: 'USER', body: 'userId'}
  }),
  action('DELETE', '/admin/password-accesses/:userId', 'AUTH.PASSWORD_ACCESS_REVOKED', 'AUTHENTICATION', 'Révocation d’un accès par mot de passe', {
    subject: {param: 'userId'},
    target: {type: 'USER', param: 'userId'}
  }),

  action('GET', '/admin/agents', 'ACCOUNT.AGENTS_VIEWED', 'ACCOUNT', 'Consultation de la liste des agents'),
  action('POST', '/admin/agents', 'ACCOUNT.AGENT_CREATED', 'ACCOUNT', 'Création d’un agent'),
  action('GET', '/admin/agents/:agentId', 'ACCOUNT.AGENT_VIEWED', 'ACCOUNT', 'Consultation d’un agent', {
    subject: {param: 'agentId'},
    target: {type: 'USER', param: 'agentId'}
  }),
  action('PATCH', '/admin/agents/:agentId/profile', 'ACCOUNT.AGENT_PROFILE_UPDATED', 'ACCOUNT', 'Modification du profil d’un agent', {
    subject: {param: 'agentId'},
    target: {type: 'USER', param: 'agentId'}
  }),
  action('PUT', '/admin/agents/:agentId/email', 'ACCOUNT.AGENT_EMAIL_CHANGED', 'ACCOUNT', 'Modification de l’adresse de connexion d’un agent', {
    subject: {param: 'agentId'},
    target: {type: 'USER', param: 'agentId'}
  }),
  action('DELETE', '/admin/agents/:agentId', 'ACCOUNT.AGENT_DISABLED', 'ACCOUNT', 'Désactivation d’un agent', {
    subject: {param: 'agentId'},
    target: {type: 'USER', param: 'agentId'}
  }),
  action('POST', '/admin/agents/:agentId/restore', 'ACCOUNT.AGENT_RESTORED', 'ACCOUNT', 'Réactivation d’un agent', {
    subject: {param: 'agentId'},
    target: {type: 'USER', param: 'agentId'}
  }),
  action('POST', '/admin/agents/:agentId/notifications/account-creation', 'ACCOUNT.AGENT_ACCOUNT_NOTIFICATION_SENT', 'ACCOUNT', 'Envoi d’une invitation à un agent', {
    subject: {param: 'agentId'},
    target: {type: 'USER', param: 'agentId'}
  }),

  action('POST', '/admin/impersonations', 'IMPERSONATION.ADMIN_STARTED', 'IMPERSONATION', 'Démarrage d’une impersonation', {
    subject: {body: 'userId'},
    target: {type: 'USER', body: 'userId'}
  }),
  action('DELETE', '/auth/impersonation', 'IMPERSONATION.ADMIN_STOPPED', 'IMPERSONATION', 'Arrêt d’une impersonation'),
  action('POST', '/service-accounts/declarants/:declarantUserId/token', 'IMPERSONATION.SERVICE_ACCOUNT_TOKEN_CREATED', 'IMPERSONATION', 'Création d’un accès déclarant pour un compte de service', {
    subject: {param: 'declarantUserId'},
    target: {type: 'USER', param: 'declarantUserId'}
  }),

  action('POST', '/declarations/validate-files', 'DECLARATION.FILES_CHECKED', 'DECLARATION', 'Vérification des fichiers avant dépôt'),
  action('POST', '/declarations', 'DECLARATION.FILE_CREATED', 'DECLARATION', 'Dépôt d’une déclaration par fichier', {
    subject: {body: 'declarantUserId'},
    target: {type: 'DECLARATION'}
  }),
  action('POST', '/declarations/quick', 'DECLARATION.QUICK_CREATED', 'DECLARATION', 'Dépôt d’une déclaration rapide', {
    subject: {body: 'declarantUserId'},
    target: {type: 'DECLARATION'}
  }),
  action('GET', '/declarations/:declarationId', 'DECLARATION.SENSITIVE_DETAIL_VIEWED', 'DECLARATION', 'Consultation des fichiers d’une déclaration', {
    target: {type: 'DECLARATION', param: 'declarationId'},
    requireUuidParams: ['declarationId']
  }),
  action('GET', '/declarations/telemetry-sources/:sourceId', 'DECLARATION.TELEMETRY_SOURCE_VIEWED', 'DECLARATION', 'Consultation d’une transmission de télérelève', {
    target: {type: 'SOURCE', param: 'sourceId'},
    requireUuidParams: ['sourceId']
  }),
  action('POST', '/declarations/quick/contact', 'DECLARATION.QUICK_CONTACT', 'DECLARATION', 'Message à l’équipe sur une saisie en ligne'),
  action('GET', '/declarations/:declarationId/quick', 'DECLARATION.QUICK_EDIT_VIEWED', 'DECLARATION', 'Consultation de la saisie en ligne modifiable', {target: {type: 'DECLARATION', param: 'declarationId'}}),
  action('PATCH', '/declarations/:declarationId/quick', 'DECLARATION.QUICK_UPDATED', 'DECLARATION', 'Correction d’une saisie en ligne', {target: {type: 'DECLARATION', param: 'declarationId'}}),
  action('POST', '/declarations/:declarationId/verification', 'DECLARATION.VERIFICATION_CHANGED', 'DECLARATION', 'Vérification d’une déclaration ou ajout d’une note interne', {target: {type: 'DECLARATION', param: 'declarationId'}}),
  action('POST', '/declarations/:declarationId/points-change-request', 'DECLARATION.POINT_CHANGE_REQUESTED', 'DECLARATION', 'Demande de modification des points d’une déclaration', {target: {type: 'DECLARATION', param: 'declarationId'}}),
  action('POST', '/declarations/:declarationId/chunks/:chunkId/reconcile', 'DECLARATION.CHUNK_RECONCILED', 'DECLARATION', 'Rapprochement d’une ligne de déclaration', {target: {type: 'CHUNK', param: 'chunkId'}}),
  action('POST', '/chunks/:chunkId/instruction', 'DECLARATION.CHUNK_INSTRUCTED', 'DECLARATION', 'Instruction d’une ligne de déclaration', {target: {type: 'CHUNK', param: 'chunkId'}}),
  action('DELETE', '/declarations/:declarationId', 'DECLARATION.DELETED', 'DECLARATION', 'Suppression d’une déclaration', {target: {type: 'DECLARATION', param: 'declarationId'}}),
  action('POST', '/admin/declarations/:declarationId/replay', 'DECLARATION.REPLAYED', 'DECLARATION', 'Rejeu d’une déclaration', {target: {type: 'DECLARATION', param: 'declarationId'}}),

  campaignAction('POST', '/campaigns', 'CAMPAIGN.CREATED', 'Création d’une campagne', {target: {type: 'COLLECTION_CAMPAIGN', captureLabel: false}}),
  campaignAction('PATCH', '/campaigns/:campaignId', 'CAMPAIGN.UPDATED', 'Modification d’une campagne'),
  campaignAction('DELETE', '/campaigns/:campaignId', 'CAMPAIGN.DELETED', 'Suppression d’une campagne brouillon'),
  campaignAction('POST', '/campaigns/:campaignId/open', 'CAMPAIGN.OPENED', 'Lancement d’une campagne'),
  campaignAction('POST', '/campaigns/:campaignId/close', 'CAMPAIGN.CLOSED', 'Clôture d’une campagne'),
  campaignAction('POST', '/campaigns/:campaignId/archive', 'CAMPAIGN.ARCHIVED', 'Archivage d’une campagne'),
  campaignAction('POST', '/campaigns/:campaignId/responses', 'CAMPAIGN.RESPONSE_ADDED', 'Ajout d’une exploitation à une campagne', {
    safeBodyFields: ['exploitationId'], requireUuidParams: ['campaignId']
  }),
  campaignAction('PUT', '/campaigns/:campaignId/responses/:responseId', 'CAMPAIGN.RESPONSE_DRAFT_SAVED', 'Enregistrement d’un brouillon de réponse', {target: {type: 'COLLECTION_RESPONSE', param: 'responseId'}}),
  campaignAction('POST', '/campaigns/:campaignId/responses/:responseId/submit', 'CAMPAIGN.RESPONSE_SUBMITTED', 'Soumission d’une réponse de campagne', {target: {type: 'COLLECTION_RESPONSE', param: 'responseId'}}),
  // Keep labels and filters for historical events after retiring these routes.
  campaignAction('POST', '/campaigns/:campaignId/meters/:compteurId/approve', 'CAMPAIGN.METER_APPROVED', 'Validation de la publication d’un compteur de campagne', {retired: true, target: {type: 'COMPTEUR', param: 'compteurId'}}),
  campaignAction('GET', '/campaigns/:campaignId/responses', 'CAMPAIGN.RESPONSES_VIEWED', 'Consultation des réponses d’une campagne', {requireUuidParams: ['campaignId']}),
  campaignAction('GET', '/campaigns/:campaignId/responses/:responseId', 'CAMPAIGN.RESPONSE_VIEWED', 'Consultation d’une réponse de campagne', {target: {type: 'COLLECTION_RESPONSE', param: 'responseId'}, requireUuidParams: ['campaignId', 'responseId']}),
  campaignAction('GET', '/campaigns/:campaignId/results', 'CAMPAIGN.RESULTS_VIEWED', 'Consultation des résultats d’une campagne', {requireUuidParams: ['campaignId']}),
  campaignAction('GET', '/campaigns/:campaignId/export', 'CAMPAIGN.RESULTS_EXPORTED', 'Export des résultats d’une campagne', {requireUuidParams: ['campaignId']}),
  campaignAction('GET', '/campaigns/:campaignId/meters/:compteurId/review', 'CAMPAIGN.METER_REVIEW_VIEWED', 'Consultation de la répartition d’un compteur de campagne', {retired: true, target: {type: 'COMPTEUR', param: 'compteurId'}, requireUuidParams: ['campaignId', 'compteurId']}),

  action('POST', '/api-imports', 'INGESTION.API_IMPORT_CREATED', 'DATA_INGESTION', 'Création d’un import API', {target: {type: 'API_IMPORT'}}),
  action('GET', '/service-accounts/me/declarants', 'INGESTION.SERVICE_ACCOUNT_DECLARANTS_VIEWED', 'DATA_INGESTION', 'Consultation des déclarants autorisés par un compte de service'),
  action('GET', '/service-accounts/declarants/:declarantUserId/context', 'INGESTION.DECLARANT_CONTEXT_VIEWED', 'DATA_INGESTION', 'Consultation du contexte d’ingestion d’un déclarant', {
    subject: {param: 'declarantUserId'},
    target: {type: 'USER', param: 'declarantUserId'}
  }),
  action('GET', '/service-accounts/declarations/:declarationId/processing-context', 'INGESTION.DECLARATION_CONTEXT_VIEWED', 'DATA_INGESTION', 'Consultation du contexte de traitement d’une déclaration', {target: {type: 'DECLARATION', param: 'declarationId'}}),
  action('POST', '/service-accounts/declarations/:declarationId/ingest', 'INGESTION.DECLARATION_SERIES_INGESTED', 'DATA_INGESTION', 'Ingestion des séries d’une déclaration', {target: {type: 'DECLARATION', param: 'declarationId'}}),
  action('POST', '/service-accounts/connectors/ingest', 'INGESTION.CONNECTOR_OUTPUT_INGESTED', 'DATA_INGESTION', 'Ingestion de données d’un connecteur'),
  action('GET', '/service-accounts/territorial-imports/sites', 'INGESTION.TERRITORIAL_SITES_VIEWED', 'DATA_INGESTION', 'Consultation des établissements autorisés pour un import territorial', {safeBodyFields: []}),
  action('POST', '/service-accounts/territorial-imports/ingestions', 'INGESTION.TERRITORIAL_IMPORT_REQUESTED', 'DATA_INGESTION', 'Traitement d’une demande d’import territorial', {safeBodyFields: []}),
  action('POST', '/service-accounts/meter-readings/ingestions', 'INGESTION.METER_READINGS_INGESTED', 'DATA_INGESTION', 'Ingestion d’observations physiques normalisées'),
  action('POST', '/admin/meter-readings/ingestions', 'INGESTION.METER_READINGS_ADMIN_INGESTED', 'DATA_INGESTION', 'Ingestion administrative d’observations physiques normalisées'),
  action('GET', '/service-accounts/meter-streams', 'INGESTION.METER_STREAMS_VIEWED', 'DATA_INGESTION', 'Consultation des flux physiques autorisés'),
  action('GET', '/exploitations/:exploitationId/meters/:meterId/allocation-settings', 'EXPLOITATION.METER_ALLOCATION_VIEWED', 'EXPLOITATION', 'Consultation de la répartition complète d’un compteur', {
    target: {type: 'EXPLOITATION', param: 'exploitationId'}, requireUuidParams: ['exploitationId', 'meterId']
  }),
  action('PUT', '/exploitations/:exploitationId/meters/:meterId/allocation-settings', 'EXPLOITATION.METER_ALLOCATION_UPDATED', 'EXPLOITATION', 'Modification datée de la répartition d’un compteur', {
    target: {type: 'EXPLOITATION', param: 'exploitationId'}, requireUuidParams: ['exploitationId', 'meterId']
  }),
  action('GET', '/exploitations/:exploitationId/meters/:meterId/readings', 'INGESTION.METER_READINGS_VIEWED', 'DATA_INGESTION', 'Consultation des index physiques globaux', {
    target: {type: 'EXPLOITATION', param: 'exploitationId'},
    requireUuidParams: ['exploitationId', 'meterId']
  }),

  action('POST', '/exports', 'EXPORT.CREATED', 'EXPORT', 'Demande d’un export', {target: {type: 'DATA_EXPORT'}}),
  action('DELETE', '/exports/:exportId', 'EXPORT.DELETED', 'EXPORT', 'Suppression d’un export', {target: {type: 'DATA_EXPORT', param: 'exportId'}}),
  action('GET', '/exports/:exportId/download', 'EXPORT.DOWNLOADED', 'EXPORT', 'Téléchargement d’un export', {target: {type: 'DATA_EXPORT', param: 'exportId'}}),
  action('GET', '/zones/:zoneId/suivi-declarations/export', 'EXPORT.DECLARATION_FOLLOWUP_DOWNLOADED', 'EXPORT', 'Export du suivi des déclarations', {
    target: {type: 'ZONE', param: 'zoneId'},
    safeQueryFields: ['startDate', 'endDate', 'periodType', 'period']
  }),
  action('GET', '/sources/:sourceId', 'EXPORT.SOURCE_FILE_ACCESSED', 'EXPORT', 'Accès au fichier source d’une déclaration', {
    target: {type: 'SOURCE', param: 'sourceId'},
    requireUuidParams: ['sourceId']
  }),

  action('POST', '/points-prelevement', 'POINT.CREATED', 'POINT', 'Création d’un point de prélèvement', {target: {type: 'POINT'}}),
  action('POST', '/collecteurs/me/points-prelevement', 'COLLECTOR.POINT_CREATED', 'POINT', 'Création d’un point par un collecteur', {target: {type: 'POINT'}}),
  action('POST', '/collecteurs/me/points-prelevement/:pointId/exploitations', 'COLLECTOR.EXPLOITATION_CREATED', 'EXPLOITATION', 'Création d’une exploitation par un collecteur', {
    target: {type: 'POINT', param: 'pointId'}, requireUuidParams: ['pointId'],
    safeBodyFields: ['requestId', 'preleveurId', 'preleveur', 'exploitation', 'campaignId', 'notifyAccountCreation'], safeBodyValueFields: []
  }),
  action('GET', '/collecteurs/me/exploitations/:exploitationId/form', 'COLLECTOR.EXPLOITATION_FORM_VIEWED', 'EXPLOITATION', 'Consultation du formulaire d’exploitation par un collecteur', {
    target: {type: 'EXPLOITATION', param: 'exploitationId'}, requireUuidParams: ['exploitationId']
  }),
  action('PATCH', '/collecteurs/me/exploitations/:exploitationId/form', 'COLLECTOR.EXPLOITATION_FORM_UPDATED', 'EXPLOITATION', 'Modification d’une exploitation par un collecteur', {
    target: {type: 'EXPLOITATION', param: 'exploitationId'}, requireUuidParams: ['exploitationId'],
    safeBodyFields: ['version', 'changes', 'meters'], safeBodyValueFields: []
  }),
  action('GET', '/collecteurs/me/preleveurs/:preleveurId/contact-details', 'COLLECTOR.PRELEVEUR_CONTACT_DETAILS_VIEWED', 'DECLARANT', 'Consultation des coordonnées d’un préleveur par un collecteur', {
    target: {type: 'DECLARANT', param: 'preleveurId'}, requireUuidParams: ['preleveurId']
  }),
  action('PATCH', '/collecteurs/me/preleveurs/:preleveurId/contact-details', 'COLLECTOR.PRELEVEUR_CONTACT_DETAILS_UPDATED', 'DECLARANT', 'Modification des coordonnées d’un préleveur par un collecteur', {
    target: {type: 'DECLARANT', param: 'preleveurId'}, requireUuidParams: ['preleveurId'],
    safeBodyFields: ['version', 'details'], safeBodyValueFields: []
  }),
  action('GET', '/collecteurs/me/points-prelevement/:pointId/form', 'COLLECTOR.POINT_FORM_VIEWED', 'POINT', 'Consultation du formulaire de point par un collecteur', {
    target: {type: 'POINT', param: 'pointId'}, requireUuidParams: ['pointId']
  }),
  action('PATCH', '/collecteurs/me/points-prelevement/:pointId/form', 'COLLECTOR.POINT_FORM_UPDATED', 'POINT', 'Modification du point, des comptages et des compteurs par un collecteur', {
    target: {type: 'POINT', param: 'pointId'}, requireUuidParams: ['pointId'],
    safeBodyFields: ['expectedUpdatedAt', 'point', 'exploitations'], safeBodyValueFields: []
  }),
  action('PATCH', '/collecteurs/:collecteurId/point-management', 'COLLECTOR.POINT_MANAGEMENT_UPDATED', 'ZONE', 'Modification de l’habilitation de gestion des points', {
    target: {type: 'COLLECTOR_POINT_MANAGEMENT', param: 'collecteurId'},
    safeBodyFields: ['enabled', 'zoneIds'], safeBodyValueFields: ['enabled']
  }),
  action('PUT', '/points-prelevement/:pointId', 'POINT.UPDATED', 'POINT', 'Modification d’un point de prélèvement', {target: {type: 'POINT', param: 'pointId'}}),
  action('DELETE', '/points-prelevement/:pointId', 'POINT.DELETED', 'POINT', 'Suppression d’un point de prélèvement', {target: {type: 'POINT', param: 'pointId'}}),
  action('PATCH', '/points-prelevement/:pointId/usage-name', 'POINT.USAGE_NAME_UPDATED', 'POINT', 'Modification du nom d’usage d’un point', {target: {type: 'POINT', param: 'pointId'}}),
  action('POST', '/zones/:zoneId/points-prelevement', 'POINT.CREATED_IN_ZONE', 'POINT', 'Création d’un point dans une zone', {target: {type: 'ZONE', param: 'zoneId'}}),
  action('PUT', '/zones/:zoneId/points-prelevement/:pointId', 'POINT.UPDATED_IN_ZONE', 'POINT', 'Modification d’un point dans une zone', {target: {type: 'POINT', param: 'pointId'}}),
  action('DELETE', '/zones/:zoneId/points-prelevement/:pointId', 'POINT.DELETED_FROM_ZONE', 'POINT', 'Suppression d’un point depuis une zone', {target: {type: 'POINT', param: 'pointId'}}),

  action('POST', '/exploitations', 'EXPLOITATION.CREATED', 'EXPLOITATION', 'Création d’une exploitation', {target: {type: 'EXPLOITATION'}}),
  action('PUT', '/exploitations/:exploitationId', 'EXPLOITATION.UPDATED', 'EXPLOITATION', 'Modification d’une exploitation', {target: {type: 'EXPLOITATION', param: 'exploitationId'}}),
  action('DELETE', '/exploitations/:exploitationId', 'EXPLOITATION.DELETED', 'EXPLOITATION', 'Suppression d’une exploitation', {target: {type: 'EXPLOITATION', param: 'exploitationId'}}),
  action('POST', '/zones/:zoneId/exploitations', 'EXPLOITATION.CREATED_IN_ZONE', 'EXPLOITATION', 'Création d’une exploitation dans une zone', {target: {type: 'ZONE', param: 'zoneId'}}),
  action('PUT', '/zones/:zoneId/exploitations/:exploitationId', 'EXPLOITATION.UPDATED_IN_ZONE', 'EXPLOITATION', 'Modification d’une exploitation dans une zone', {target: {type: 'EXPLOITATION', param: 'exploitationId'}}),
  action('DELETE', '/zones/:zoneId/exploitations/:exploitationId', 'EXPLOITATION.DELETED_FROM_ZONE', 'EXPLOITATION', 'Suppression d’une exploitation depuis une zone', {target: {type: 'EXPLOITATION', param: 'exploitationId'}}),
  action('PATCH', '/collecteurs/:collecteurId/exploitations', 'COLLECTEUR.EXPLOITATIONS_UPDATED', 'EXPLOITATION', 'Modification en masse des exploitations d’un collecteur', {
    subject: {param: 'collecteurId'},
    target: {type: 'DECLARANT', param: 'collecteurId'}
  }),

  action('POST', '/declarants', 'DECLARANT.CREATED', 'DECLARANT', 'Création d’un déclarant', {target: {type: 'DECLARANT'}}),
  action('PUT', '/declarants/:declarantId', 'DECLARANT.UPDATED', 'DECLARANT', 'Modification d’un déclarant', {
    subject: {param: 'declarantId'},
    target: {type: 'DECLARANT', param: 'declarantId'}
  }),
  action('DELETE', '/declarants/:declarantId', 'DECLARANT.DELETED', 'DECLARANT', 'Suppression d’un déclarant', {
    subject: {param: 'declarantId'},
    target: {type: 'DECLARANT', param: 'declarantId'}
  }),
  action('PUT', '/declarants/:declarantId/zones', 'DECLARANT.ZONES_UPDATED', 'DECLARANT', 'Modification des zones d’un déclarant', {
    subject: {param: 'declarantId'},
    target: {type: 'DECLARANT', param: 'declarantId'}
  }),
  action('PUT', '/declarants/:declarantId/contact-emails', 'DECLARANT.CONTACT_EMAILS_UPDATED', 'DECLARANT', 'Modification des emails de contact d’un déclarant', {
    subject: {param: 'declarantId'},
    target: {type: 'DECLARANT', param: 'declarantId'}
  }),
  action('POST', '/declarants/:declarantId/declaration-types', 'DECLARANT.DECLARATION_TYPE_ADDED', 'DECLARANT', 'Ajout d’un type de déclaration autorisé', {subject: {param: 'declarantId'}, target: {type: 'DECLARANT', param: 'declarantId'}}),
  action('PUT', '/declarants/:declarantId/declaration-types/:linkId', 'DECLARANT.DECLARATION_TYPE_UPDATED', 'DECLARANT', 'Modification d’un type de déclaration autorisé', {subject: {param: 'declarantId'}, target: {type: 'DECLARANT_DECLARATION_TYPE', param: 'linkId'}}),
  action('DELETE', '/declarants/:declarantId/declaration-types/:linkId', 'DECLARANT.DECLARATION_TYPE_REMOVED', 'DECLARANT', 'Retrait d’un type de déclaration autorisé', {subject: {param: 'declarantId'}, target: {type: 'DECLARANT_DECLARATION_TYPE', param: 'linkId'}}),
  action('POST', '/declarants/:declarantId/notifications/account-creation', 'DECLARANT.ACCOUNT_NOTIFICATION_SENT', 'DECLARANT', 'Envoi d’une invitation à un déclarant', {subject: {param: 'declarantId'}, target: {type: 'DECLARANT', param: 'declarantId'}}),
  action('PATCH', '/users/me/profile', 'ACCOUNT.PROFILE_UPDATED', 'ACCOUNT', 'Modification des informations personnelles'),
  action('POST', '/users/me/email-change', 'ACCOUNT.PRIMARY_EMAIL_CHANGE_REQUESTED', 'ACCOUNT', 'Demande de changement de l’adresse email de connexion'),
  action('POST', '/users/me/email-aliases', 'ACCOUNT.EMAIL_ALIAS_ADDITION_REQUESTED', 'ACCOUNT', 'Demande d’ajout d’une adresse email de connexion'),
  action('DELETE', '/users/me/email-aliases/:emailAliasId', 'ACCOUNT.EMAIL_ALIAS_REMOVED', 'ACCOUNT', 'Suppression d’une adresse email de connexion', {target: {type: 'EMAIL_ALIAS', param: 'emailAliasId'}}),
  action('POST', '/users/me/email-verifications/:verificationId/resend', 'ACCOUNT.EMAIL_VERIFICATION_RESENT', 'ACCOUNT', 'Nouvel envoi d’un email de validation', {target: {type: 'EMAIL_VERIFICATION', param: 'verificationId'}}),
  action('DELETE', '/users/me/email-verifications/:verificationId', 'ACCOUNT.EMAIL_VERIFICATION_CANCELLED', 'ACCOUNT', 'Annulation d’une validation d’adresse email', {target: {type: 'EMAIL_VERIFICATION', param: 'verificationId'}}),
  action('POST', '/declarants/:declarantId/email-aliases', 'DECLARANT.EMAIL_ALIAS_ADDED_BY_AGENT', 'DECLARANT', 'Ajout d’une adresse email secondaire par un agent', {subject: {param: 'declarantId'}, target: {type: 'DECLARANT', param: 'declarantId'}}),
  action('DELETE', '/declarants/:declarantId/email-aliases/:emailAliasId', 'DECLARANT.EMAIL_ALIAS_REMOVED_BY_AGENT', 'DECLARANT', 'Suppression d’une adresse email secondaire par un agent', {subject: {param: 'declarantId'}, target: {type: 'EMAIL_ALIAS', param: 'emailAliasId'}}),

  action('PUT', '/zones/:zoneId/declaration-settings', 'ZONE.DECLARATION_SETTINGS_UPDATED', 'ZONE', 'Modification des paramètres de déclaration d’une zone', {target: {type: 'ZONE', param: 'zoneId'}}),
  action('PATCH', '/zones/:zoneId/resource-settings', 'ZONE.RESOURCE_SETTINGS_UPDATED', 'ZONE', 'Modification du type de ressource gérée du SAGE', {target: {type: 'ZONE', param: 'zoneId'}}),
  action('POST', '/zones/:zoneId/declaration-period-overrides', 'ZONE.DECLARATION_OVERRIDE_CREATED', 'ZONE', 'Création d’une exception de période de déclaration', {target: {type: 'ZONE', param: 'zoneId'}}),
  action('PUT', '/zones/:zoneId/declaration-period-overrides/:overrideId', 'ZONE.DECLARATION_OVERRIDE_UPDATED', 'ZONE', 'Modification d’une exception de période de déclaration', {target: {type: 'DECLARATION_OVERRIDE', param: 'overrideId'}}),
  action('DELETE', '/zones/:zoneId/declaration-period-overrides/:overrideId', 'ZONE.DECLARATION_OVERRIDE_DELETED', 'ZONE', 'Suppression d’une exception de période de déclaration', {target: {type: 'DECLARATION_OVERRIDE', param: 'overrideId'}}),
  action('POST', '/zones/:zoneId/monitoring-stations', 'ZONE.MONITORING_STATION_ADDED', 'ZONE', 'Ajout d’une station de suivi à une zone', {target: {type: 'ZONE', param: 'zoneId'}}),
  action('PATCH', '/zones/:zoneId/monitoring-stations/:associationId', 'ZONE.MONITORING_STATION_UPDATED', 'ZONE', 'Modification d’une station de suivi d’une zone', {target: {type: 'ZONE_MONITORING_STATION', param: 'associationId'}}),
  action('DELETE', '/zones/:zoneId/monitoring-stations/:associationId', 'ZONE.MONITORING_STATION_REMOVED', 'ZONE', 'Retrait d’une station de suivi d’une zone', {target: {type: 'ZONE_MONITORING_STATION', param: 'associationId'}}),
  action('POST', '/zones/:zoneId/instructeurs', 'ZONE.AGENT_ADDED', 'ZONE', 'Ajout d’un agent à une zone', {target: {type: 'ZONE', param: 'zoneId'}, subject: {body: 'instructorUserId'}}),
  action('PATCH', '/zones/:zoneId/instructeurs/:instructorUserId', 'ZONE.AGENT_PERMISSIONS_UPDATED', 'ZONE', 'Modification des droits d’un agent', {target: {type: 'ZONE', param: 'zoneId'}, subject: {param: 'instructorUserId'}}),
  action('PUT', '/zones/:zoneId/instructeurs/:instructorUserId/dashboard-default', 'ZONE.AGENT_DASHBOARD_DEFAULT_UPDATED', 'ZONE', 'Modification de la zone par défaut d’un agent', {target: {type: 'ZONE', param: 'zoneId'}, subject: {param: 'instructorUserId'}}),
  action('DELETE', '/zones/:zoneId/instructeurs/:instructorUserId', 'ZONE.AGENT_REMOVED', 'ZONE', 'Retrait d’un agent d’une zone', {target: {type: 'ZONE', param: 'zoneId'}, subject: {param: 'instructorUserId'}}),
  action('POST', '/zones/:zoneId/instructeurs/:instructorUserId/notifications/account-creation', 'ZONE.AGENT_ACCOUNT_NOTIFICATION_SENT', 'ZONE', 'Envoi d’une invitation à un agent', {target: {type: 'ZONE', param: 'zoneId'}, subject: {param: 'instructorUserId'}}),
  action('POST', '/zones/:zoneId/instructeurs/:instructorUserId/notifications/zone-attachment', 'ZONE.AGENT_ATTACHMENT_NOTIFICATION_SENT', 'ZONE', 'Notification de rattachement d’un agent à une zone', {target: {type: 'ZONE', param: 'zoneId'}, subject: {param: 'instructorUserId'}}),

  action('GET', '/documents/:documentId', 'DOCUMENT.FILE_ACCESSED', 'DOCUMENT', 'Accès à un document', {target: {type: 'DOCUMENT', param: 'documentId'}, requireUuidParams: ['documentId']}),
  action('POST', '/preleveurs/:declarantId/documents', 'DOCUMENT.CREATED', 'DOCUMENT', 'Ajout d’un document', {subject: {param: 'declarantId'}, target: {type: 'DECLARANT', param: 'declarantId'}}),
  action('PUT', '/documents/:documentId', 'DOCUMENT.UPDATED', 'DOCUMENT', 'Modification d’un document', {target: {type: 'DOCUMENT', param: 'documentId'}}),
  action('DELETE', '/documents/:documentId', 'DOCUMENT.DELETED', 'DOCUMENT', 'Suppression d’un document', {target: {type: 'DOCUMENT', param: 'documentId'}}),
  action('POST', '/preleveurs/:declarantId/regles', 'RULE.CREATED', 'DOCUMENT', 'Ajout d’une règle', {subject: {param: 'declarantId'}, target: {type: 'DECLARANT', param: 'declarantId'}}),
  action('PUT', '/regles/:regleId', 'RULE.UPDATED', 'DOCUMENT', 'Modification d’une règle', {target: {type: 'RULE', param: 'regleId'}}),
  action('DELETE', '/regles/:regleId', 'RULE.DELETED', 'DOCUMENT', 'Suppression d’une règle', {target: {type: 'RULE', param: 'regleId'}}),

  action('POST', '/admin/service-accounts', 'SERVICE_ACCOUNT.CREATED', 'SERVICE_ACCOUNT', 'Création d’un compte de service', {target: {type: 'SERVICE_ACCOUNT'}}),
  action('PUT', '/admin/service-accounts/:serviceAccountId', 'SERVICE_ACCOUNT.UPDATED', 'SERVICE_ACCOUNT', 'Modification d’un compte de service', {target: {type: 'SERVICE_ACCOUNT', param: 'serviceAccountId'}}),
  action('DELETE', '/admin/service-accounts/:serviceAccountId', 'SERVICE_ACCOUNT.DISABLED', 'SERVICE_ACCOUNT', 'Désactivation d’un compte de service', {target: {type: 'SERVICE_ACCOUNT', param: 'serviceAccountId'}}),
  action('POST', '/admin/service-accounts/:serviceAccountId/restore', 'SERVICE_ACCOUNT.RESTORED', 'SERVICE_ACCOUNT', 'Réactivation d’un compte de service', {target: {type: 'SERVICE_ACCOUNT', param: 'serviceAccountId'}}),
  action('POST', '/admin/service-accounts/:serviceAccountId/credentials', 'SERVICE_ACCOUNT.CREDENTIAL_CREATED', 'SERVICE_ACCOUNT', 'Création d’un identifiant de compte de service', {target: {type: 'SERVICE_ACCOUNT', param: 'serviceAccountId'}}),
  action('DELETE', '/admin/service-accounts/:serviceAccountId/credentials/:credentialId', 'SERVICE_ACCOUNT.CREDENTIAL_REVOKED', 'SERVICE_ACCOUNT', 'Révocation d’un identifiant de compte de service', {target: {type: 'SERVICE_ACCOUNT_CREDENTIAL', param: 'credentialId'}}),
  action('POST', '/admin/service-accounts/:serviceAccountId/declarants', 'SERVICE_ACCOUNT.DECLARANT_ADDED', 'SERVICE_ACCOUNT', 'Autorisation d’un déclarant pour un compte de service', {target: {type: 'SERVICE_ACCOUNT', param: 'serviceAccountId'}, subject: {body: 'declarantUserId'}}),
  action('PUT', '/admin/service-accounts/:serviceAccountId/declarants/:linkId', 'SERVICE_ACCOUNT.DECLARANT_LINK_UPDATED', 'SERVICE_ACCOUNT', 'Modification d’une autorisation de compte de service', {target: {type: 'SERVICE_ACCOUNT_DECLARANT', param: 'linkId'}}),
  action('DELETE', '/admin/service-accounts/:serviceAccountId/declarants/:linkId', 'SERVICE_ACCOUNT.DECLARANT_REMOVED', 'SERVICE_ACCOUNT', 'Retrait d’un déclarant d’un compte de service', {target: {type: 'SERVICE_ACCOUNT_DECLARANT', param: 'linkId'}}),

  action('PUT', '/admin/declaration-notifications/settings/:notificationType/:periodType', 'NOTIFICATION.SETTING_UPDATED', 'NOTIFICATION', 'Modification d’un paramètre de notification', {target: {type: 'NOTIFICATION_SETTING'}, safeParamFields: ['notificationType', 'periodType']}),
  action('POST', '/admin/declaration-notifications/send-now', 'NOTIFICATION.SENT_MANUALLY', 'NOTIFICATION', 'Envoi manuel de notifications'),
  action('POST', '/admin/declaration-notifications/runs/:runId/retry-failures', 'NOTIFICATION.FAILURES_RETRIED', 'NOTIFICATION', 'Nouvelle tentative des notifications en échec', {target: {type: 'NOTIFICATION_RUN', param: 'runId'}}),

  action('POST', '/admin/declaration-types', 'CONFIGURATION.DECLARATION_TYPE_CREATED', 'CONFIGURATION', 'Création d’un type de déclaration', {target: {type: 'DECLARATION_TYPE'}}),
  action('PUT', '/admin/declaration-types/:declarationTypeId', 'CONFIGURATION.DECLARATION_TYPE_UPDATED', 'CONFIGURATION', 'Modification d’un type de déclaration', {target: {type: 'DECLARATION_TYPE', param: 'declarationTypeId'}}),
  action('DELETE', '/admin/declaration-types/:declarationTypeId', 'CONFIGURATION.DECLARATION_TYPE_DISABLED', 'CONFIGURATION', 'Désactivation d’un type de déclaration', {target: {type: 'DECLARATION_TYPE', param: 'declarationTypeId'}}),
  action('POST', '/admin/declaration-types/:declarationTypeId/restore', 'CONFIGURATION.DECLARATION_TYPE_RESTORED', 'CONFIGURATION', 'Réactivation d’un type de déclaration', {target: {type: 'DECLARATION_TYPE', param: 'declarationTypeId'}}),

  action('GET', '/admin/audit-events', 'AUDIT.LOG_VIEWED', 'AUDIT', 'Consultation du journal d’audit', {
    safeQueryFields: ['page', 'pageSize', 'from', 'to', 'period', 'actionTypes', 'outcomes']
  }),
  action('GET', '/admin/audit-events/:eventId', 'AUDIT.EVENT_VIEWED', 'AUDIT', 'Consultation du détail d’un événement d’audit', {
    target: {type: 'AUDIT_EVENT', param: 'eventId'},
    requireUuidParams: ['eventId']
  }),
  action('GET', '/audit-history/:resourceType/:resourceId', 'AUDIT.RESOURCE_HISTORY_VIEWED', 'AUDIT', 'Consultation de l’historique d’une ressource', {
    target: {type: 'AUDIT_RESOURCE', param: 'resourceId'},
    requireUuidParams: ['resourceId'],
    safeParamFields: ['resourceType']
  })
])

const compiledActions = AUDIT_ACTIONS.filter(entry => !entry.retired).map(entry => ({
  ...entry,
  matcher: match(entry.path, {decode: decodeURIComponent, end: true})
}))

function hasRequiredUuidParams(entry, params) {
  return (entry.requireUuidParams ?? []).every(name => UUID_PATTERN.test(params[name] ?? ''))
}

export function findAuditAction(method, path) {
  for (const entry of compiledActions) {
    if (entry.method !== method.toUpperCase()) {
      continue
    }

    const result = entry.matcher(path)

    if (result && hasRequiredUuidParams(entry, result.params)) {
      return {
        ...entry,
        matcher: undefined,
        params: result.params
      }
    }
  }

  return null
}

export function getAuditActionOptions() {
  return Object.entries(AUDIT_ACTION_CATEGORIES).map(([category, label]) => ({
    category,
    label,
    actions: AUDIT_ACTIONS
      .filter(actionEntry => actionEntry.category === category)
      .map(actionEntry => ({
        value: actionEntry.type,
        label: actionEntry.label
      }))
  }))
}

/* eslint-enable max-params */
