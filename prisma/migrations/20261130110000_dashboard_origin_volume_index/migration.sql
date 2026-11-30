-- Keep the three current and historical volume codes in sync with VOLUME_METRIC_TYPE_CODES.
-- One statement so PostgreSQL can build the index while ingestion continues.
CREATE INDEX CONCURRENTLY "ChunkValue_dashboard_volume_idx"
  ON "ChunkValue" ("chunkId") INCLUDE ("periodStart", "periodEnd", frequency, value)
  WHERE "metricTypeCode" IN ('volume', 'volume prélevé', 'volume rejeté')
    AND "periodEnd" >= "periodStart";
