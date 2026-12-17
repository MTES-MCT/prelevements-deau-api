UPDATE "DeclarationType"
SET name = 'Réunion – camion citerne', "updatedAt" = CURRENT_TIMESTAMP
WHERE code IN ('reunion_camion_citerne', 'reunion-camion-citerne')
  AND name IN ('Réunion — camion citerne', 'Réunion camion citerne', 'Réunion — camion-citerne', 'Réunion – camion-citerne');
