# Séries et agrégations

Les endpoints de séries utilisent les identifiants UUID actuels des points, préleveurs, déclarants et sources. Les anciens identifiants numériques ou ObjectId ne sont plus acceptés.

## Endpoints

- `GET /series` : recherche de métadonnées de séries.
- `GET /series/{seriesId}` : détail d'une série.
- `GET /series/{seriesId}/values` : valeurs d'une série.
- `GET /aggregated-series` : agrégation temporelle et/ou spatiale.
- `GET /aggregated-series/options` : options disponibles pour un périmètre donné.

## Paramètres de périmètre

Au moins un périmètre doit être fourni selon l'endpoint :

- `pointIds`
- `preleveurId`
- `collecteurId`
- `sourceId`

Les listes utilisent une séparation par virgule.

## Agrégation

Les paramètres attendus par l'agrégation sont :

- `metricTypeCode`
- `pointFlowType` (optionnel : `PRELEVEMENT` ou `REJET`)
- `startDate`
- `endDate`
- `aggregationFrequency`
- `spatialOperator` et `temporalOperator` selon le type de métrique

Les volumes cumulatifs supportent la somme. Les débits et mesures instantanées supportent les opérateurs temporels adaptés (`mean`, `min`, `max` selon la configuration du paramètre).

Pour les débits, le calcul reprend la règle de La Réunion.

1. Pour chaque série de chaque point, appliquer l’opérateur choisi aux mesures du jour. Des lots successifs d’une même série sont regroupés. Deux suivis distincts au même point, par exemple à des profondeurs différentes, conservent chacun leur résultat.
2. Additionner les résultats des séries disponibles ce jour-là. Une mesure de 0 participe au calcul. L’absence de mesure n’ajoute aucune valeur.
3. À la semaine, au mois, au trimestre ou à l’année, appliquer le même opérateur aux résultats journaliers. Pour une moyenne, chaque jour renseigné compte une fois, quel que soit le nombre de mesures de la journée.

Par exemple, deux points donnent respectivement 2 et 8 L/s à 10 h, puis 5 et 1 L/s à 10 h 15. Leurs moyennes journalières sont de 3,5 et 4,5 L/s, soit 8 L/s au total. Le minimum affiché est de 3 L/s (2 + 1) et le maximum de 13 L/s (5 + 8). Les pointes des deux points peuvent donc avoir eu lieu à des heures différentes.

Lorsqu’un fichier de La Réunion fournit à la fois des débits bruts et des extrema journaliers, la vue graphique calcule la moyenne sur les seuls relevés bruts. Pour le maximum, elle retient la plus grande valeur entre les relevés bruts et le maximum déclaré pour le même suivi, en heure locale. Le minimum suit la règle symétrique. Avec des relevés de 2 et 8 m³/h et un maximum journalier déclaré de 10 m³/h, le graphique affiche donc 5 m³/h en moyenne, 2 m³/h au minimum et 10 m³/h au maximum. Seuls les extrema couvrant une journée entière de minuit à minuit sont compatibles avec ce calcul. Les unités différentes restent séparées.

Les fréquences d'affichage disponibles sont `15 minutes`, `1 hour`, `6 hours`, `1 day`, `1 week`, `1 month`, `1 quarter` et `1 year`. La fréquence hebdomadaire utilise les semaines ISO.

### Répartition des valeurs cumulatives

`GET /aggregated-series` répartit uniformément chaque valeur cumulative sur sa période source semi-ouverte `[periodStart, periodEnd)`, avant de l'agréger au pas demandé. La contribution d'une journée correspond à :

```text
valeur déclarée × durée de chevauchement avec la journée / durée totale déclarée
```

La fenêtre demandée est elle aussi semi-ouverte : `[startDate, endDate + 1 jour)`. Une période source qui chevauche cette fenêtre est retenue, puis seules ses contributions comprises dans la fenêtre sont retournées. Le dénominateur reste la durée source complète : une fenêtre partielle ne renormalise donc jamais le volume.

Cette répartition sert uniquement à la visualisation. Elle ne modifie ni la valeur ni la période enregistrées. La répartition ne concerne pas les mesures instantanées, notamment les index et les débits.

La réponse expose systématiquement le mode dans `metadata.distribution` :

```json
{
  "applied": true,
  "method": "uniform-over-period",
  "purpose": "display"
}
```

`applied` vaut `false` pour une mesure instantanée.

## Tests associés

Les comportements d'agrégation sont couverts par :

- `lib/handlers/__tests__/series-aggregation.js`
- `lib/handlers/__tests__/series-aggregation-options.test.js`
- `lib/handlers/__tests__/series-aggregation-utils.js`
- `lib/models/__tests__/series.js`
