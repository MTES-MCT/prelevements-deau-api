-- Irregular observations are a small fraction of the telemetry history.
-- Cover meter calendar bounds and period presence, including zero-duration records.
CREATE INDEX CONCURRENTLY "ChunkValue_dashboard_irregular_idx"
  ON "ChunkValue" ("chunkId") INCLUDE ("periodStart", "periodEnd", "metricTypeCode")
  WHERE frequency = 'irregular';
