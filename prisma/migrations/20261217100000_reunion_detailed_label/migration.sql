UPDATE "DeclarationType"
SET name = 'Réunion – suivi détaillé', "updatedAt" = CURRENT_TIMESTAMP
WHERE code IN ('reunion_multi_param', 'reunion-multi-param')
  AND name IN ('Réunion — suivi des prélèvements', 'Réunion – suivi des prélèvements', 'Suivi des prélèvements et de la qualité');
