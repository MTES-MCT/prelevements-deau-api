# Import des mesures annuelles GIDAF

Depuis la racine du dépôt API, utiliser la version de Node indiquée dans `.nvmrc`, les dépendances installées par `npm ci` et le client généré par `npx prisma generate`. La connexion PostgreSQL est celle de `DATABASE_URL`. L’appel à GIDAF doit provenir d’une adresse IP autorisée par le BRGM.

## Simuler pour une zone

```sh
node scripts/import-gidaf-pdo.js --zone sage-SAGE06025 --annee 2026 --dry-run --sortie /tmp/bilan-gidaf-blv
```

Le script accepte le code ou l’UUID d’une zone PE. La simulation est le mode par défaut. Le répertoire de sortie doit être nouveau. S’il est omis, la commande crée un répertoire temporaire privé et affiche son chemin. Chaque établissement est comparé à PE dans une transaction en lecture seule.

Le classeur `bilan.xlsx` présente le bilan, les établissements, les points, le détail des mesures et les anomalies du recensement. Le bilan distingue les volumes prélevés et rejetés. Les colonnes de volumes avant/après portent sur les mesures que la commande propose d’écrire. Le rapport `bilan.json` conserve les identifiants PE, les motifs de décision et l’empreinte des fichiers reçus. Une erreur de téléchargement ou de lecture est signalée par un code de sortie non nul et reste visible dans le bilan.

## Données comparées

Géorisques fournit les établissements situés dans le polygone de la zone. Le code AIOT à dix chiffres sert à demander l’export annuel `/api/partenaires/etablissements/{code}/PDO/{année}`. Les coordonnées de chaque point viennent du classeur GIDAF. Le site et ses points peuvent se trouver dans des zones différentes.

Une ICPE identifiée dans Géorisques peut avoir une fiche préleveur même si son SIRET manque, ou si son classeur GIDAF est absent, illisible ou momentanément indisponible. Dans ces cas, seuls les points et mesures d’un classeur lisible et vérifié peuvent être ajoutés. Un rapprochement incertain entre plusieurs fiches PE figure dans le bilan.

Un volume en m³ alimente la série du point. Sur un point de rejet, le « Volume moyen journalier » (paramètre 1552, m³/j) donne un volume en m³ pour chaque date de la période de mesure, début et fin inclus. Une valeur de 8 m³/j du 10 au 12 donne ainsi trois volumes de 8 m³. Le détail conserve la ligne source et sa période. En base, chaque jour issu de cette moyenne garde ses dates d’origine, son unité m³/j et le code 1552. Si une mesure journalière directe de même valeur existe, elle est retenue. Les jours déjà couverts par un total mensuel figurent également en détail. Un index nécessite un relevé daté et un compteur identifiable. Les points alimentés par le réseau d’eau potable conservent l’origine AEP.

## Appliquer pour une zone

L’écriture nécessite `--apply` à la place de `--dry-run` et une base contenant les migrations du dépôt. Chaque établissement est traité dans sa propre transaction. Une valeur corrigée de ce flux GIDAF est historisée. Une valeur déjà déclarée dans PE est préservée. Les rapprochements incertains figurent dans le bilan. Une absence de fichier ou de ligne ne supprime aucune mesure antérieure.

Le premier essai BLV est prévu en simulation sur testing. La commande ne configure aucune tâche périodique.

## Synchronisation par l’orchestrateur

L’orchestrateur authentifié utilise les deux routes `/service-accounts/territorial-imports` documentées dans OpenAPI. Il recense les ICPE une fois par zone, télécharge et vérifie le classeur annuel, puis transmet ses données normalisées en JSON, établissement par établissement. Deux réponses métier GIDAF autorisent la transmission de la fiche seule, `no-analysis` et `unknown-site`. Une erreur technique est à réessayer.

Côté API, `GIDAF_PDO_SCOPES` associe l’UUID du compte de service aux codes ou UUID des zones autorisées, par exemple `{"<uuid-du-compte>":["sage-SAGE06025"]}`. `GIDAF_PDO_TICKET_SECRET` est une clé aléatoire dédiée, identique sur les instances API du même environnement. Un ticket lie le compte, la zone et les données de l’établissement pendant 24 heures. Les autorisations et l’appartenance géographique sont revérifiées à l’ingestion. Par défaut, les requêtes simulent l’import. Une application explicite utilise la même transaction et les mêmes règles de rapprochement que la commande locale.
