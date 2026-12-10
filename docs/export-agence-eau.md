# Export annuel Agence de l’eau

Dans **Agents**, ouvrir l’accès de l’agent à une zone, puis cocher **Export annuel Agence de l’eau** dans les droits d’export. Dans **Exports**, sélectionner le format, la ou les zones autorisées et l’année. Le téléchargement est disponible dans l’historique de l’agent après génération.

Le millésime est l’année de fin de campagne. Pour 2026 les bornes demandées sont le 1er novembre 2025 et le 31 octobre 2026. Le classeur contient les préleveurs, les compteurs physiques et les points. Les identifiants sont du texte. Les index sont en m³ et leur coefficient de lecture exporté vaut 1. Un même compteur partagé apparaît une seule fois. La clé de répartition rattache les parts connues aux redevables. Consulter la remarque avant de reprendre une ligne présentant une donnée manquante ou une répartition partielle.

## Référentiel annuel de l’Agence Adour-Garonne

Les identifiants de redevable, de dossier et de comptage sont distincts. Un redevable peut avoir plusieurs dossiers pour un même compteur. L’import rapproche les onglets **Liste compteurs OUGC** et **Points de prélèvements** du référentiel transmis par l’Agence. Il conserve les identifiants de correspondance, dont le SIRET lorsque le référentiel le fournit, le type de compteur, le forfait et l’indication de partage. Un SIRET permet de retrouver un redevable seulement si le compteur et le point le confirment sans ambiguïté. Les noms, adresses, index et volumes du fichier de référence ne sont pas importés. Les parts datées et les mesures proviennent de Partageons l’eau.

La commande s’exécute dans l’environnement de l’API, avec la base cible configurée. Vérifier la zone et le millésime du classeur, puis simuler :

```sh
node scripts/dropt/import-agency-reference.js --file /chemin/prive/referentiel.xlsx --zone UUID_DE_LA_ZONE --year 2026
```

Le bilan indique le nombre de correspondances nouvelles, modifiées et retirées, et les lignes de points sans compteur correspondant dans la liste Agence. Pour intégrer le fichier contrôlé, relancer la même commande avec `--apply`. Elle remplace en une transaction les seules correspondances de cette zone et de cette campagne. Rejouer le même fichier doit donner zéro ajout, modification et retrait. Pour une autre année ou zone, fournir son propre référentiel. Les mesures de la base restent exportables en cas de référence manquante, avec les identifiants non établis laissés vides.

[Exemple synthétique du classeur 2026](exemples/export-agence-eau-2026.xlsx)
