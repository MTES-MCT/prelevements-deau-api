# Export annuel Agence de l’eau

Dans **Agents**, ouvrir l’accès de l’agent à une zone, puis cocher **Export annuel Agence de l’eau** dans les droits d’export. Dans **Exports**, sélectionner le format, la ou les zones autorisées et l’année. Le téléchargement est disponible dans l’historique de l’agent après génération.

Le millésime est l’année de fin de campagne. Pour 2026 les bornes demandées sont le 1er novembre 2025 et le 31 octobre 2026. Le classeur présente les préleveurs, les compteurs physiques, les points et les répartitions. L’onglet **Lexique** explique chaque colonne et précise comment interpréter une cellule vide ou un volume égal à zéro. Les identifiants sont du texte. Les index sont en m³ et leur coefficient de lecture exporté vaut 1. Un même compteur partagé apparaît une seule fois. L’onglet **Répartitions** contient une ligne par compteur, redevable et période de validité. La part est un pourcentage Excel. **Début dans la campagne** et **Fin dans la campagne** délimitent les jours couverts par l’export. **Date de fin de la clé de répartition** indique le dernier jour d’application de la clé lorsqu’il est établi dans PE, y compris si ce jour tombe après le 31 octobre. La cellule reste vide si aucune fin n’est établie. L’identifiant du compteur permet de retrouver sa fiche dans l’onglet **Compteurs**.

En télérelève, l’index de début est le premier relevé du jour d’ouverture et l’index de fin le dernier relevé du jour de clôture, en heure de Paris. Le volume télérelevé exige des publications validées qui couvrent tout l’intervalle entre ces deux relevés. Lorsque la clé couvre seulement une partie de la campagne, chaque relevé autorisé à sa date peut apparaître. Le volume annuel reste vide si la répartition ne peut pas être établie.

Pour le Dropt en 2026, si aucun index du 1er novembre n’est disponible, l’export peut utiliser le relevé du 31 octobre 2025 prérempli par l’OUGC dans PE. Le compteur, l’exploitation et la provenance du relevé doivent être confirmés. La date réelle figure dans **Date du relevé de début**. Ce relevé peut servir au calcul du volume lorsque les autres contrôles sont satisfaits.

Par défaut, le classeur inclut aussi les points sans identifiant Agence. La case **Uniquement les points disposant d’un identifiant Agence de l’eau** filtre sur l’identifiant du point. Si un compteur dessert aussi un point exclu, ses index physiques et le motif d’un changement restent masqués. Seules les parts publiées des points retenus peuvent figurer dans le volume. Les pourcentages restent inchangés.

Dans **Compteurs**, chaque index a sa propre source. **Changement de compteur** reprend le motif renseigné par le préleveur. **Remarque** signale les anomalies qui expliquent un volume absent. Dans **Points de prélèvement**, X et Y sont exprimés en mètres en Lambert-93 en métropole et en degrés en WGS84 en outre-mer, dans l’ordre longitude puis latitude. Le système est indiqué sur chaque ligne.

## Référentiel annuel de l’Agence Adour-Garonne

Les identifiants de redevable, de dossier et de comptage sont distincts. Un redevable peut avoir plusieurs dossiers pour un même compteur. L’import rapproche les onglets **Liste compteurs OUGC** et **Points de prélèvements** du référentiel transmis par l’Agence. Il conserve les identifiants de correspondance, dont le SIRET lorsque le référentiel le fournit, le type de compteur, le forfait et l’indication de partage. Un SIRET permet de retrouver un redevable seulement si le compteur et le point le confirment sans ambiguïté. Les noms, adresses, index et volumes du fichier de référence ne sont pas importés. Les parts datées et les mesures proviennent de Partageons l’eau.

Dans l’onglet **Compteurs**, la colonne **Code de comptage** réunit les codes Agence connus et les codes des exploitations enregistrés dans PE. Les codes Agence apparaissent en premier. Les valeurs identiques sont affichées une seule fois. Pour la campagne Dropt 2026, une correspondance AEAG conservée dans la collecte peut aussi renseigner le code Agence lorsque la réponse publiée confirme le compteur. Le numéro de dossier provient du référentiel annuel. Les SIRET des préleveurs concernés figurent aussi dans **Compteurs**. Dans **Points de prélèvement** et **Répartitions**, les codes de comptage permettent le rapprochement avec les données métier. L’identifiant PE distingue les compteurs lorsque le code est absent ou partagé.

La commande s’exécute dans l’environnement de l’API, avec la base cible configurée. Vérifier la zone et le millésime du classeur, puis simuler :

```sh
node scripts/dropt/import-agency-reference.js --file /chemin/prive/referentiel.xlsx --zone UUID_DE_LA_ZONE --year 2026
```

Le bilan indique le nombre de correspondances nouvelles, modifiées et retirées, et les lignes de points sans compteur correspondant dans la liste Agence. Pour intégrer le fichier contrôlé, relancer la même commande avec `--apply`. Elle remplace en une transaction les seules correspondances de cette zone et de cette campagne. Rejouer le même fichier doit donner zéro ajout, modification et retrait. Pour une autre année ou zone, fournir son propre référentiel. Les mesures de la base restent exportables en cas de référence manquante, avec les identifiants non établis laissés vides.

[Exemple synthétique du classeur 2026](exemples/export-agence-eau-2026.xlsx)
