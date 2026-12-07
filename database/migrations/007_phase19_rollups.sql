-- Phase 19 — Hourly rollups + ingestion offset.
--
-- `monitor_hourly_rollup` holds per-hour summaries so the metrics endpoint can
-- answer p50/p95/p99 and uptime questions in O(hours) rows regardless of how
-- many raw checks ran in that hour.
--
-- One row per (monitor_id, hour_bucket, region). The region-breakdown allows
-- quorum-aware reporting without re-scanning raw results.

-- @UP

CREATE TABLE monitor_hourly_rollup (
  id BIGINT UNSIGNED PRIMARY KEY AUTO_INCREMENT,
  monitor_id BIGINT UNSIGNED NOT NULL,
  region VARCHAR(64) NOT NULL DEFAULT 'default',
  -- Start of the hour (UTC, DATETIME(3) at :00:00.000).
  hour_bucket DATETIME(3) NOT NULL,
  count_success INT UNSIGNED NOT NULL DEFAULT 0,
  count_failure INT UNSIGNED NOT NULL DEFAULT 0,
  count_timeout INT UNSIGNED NOT NULL DEFAULT 0,
  count_blocked INT UNSIGNED NOT NULL DEFAULT 0,
  -- Latency percentiles are over successful checks only (so timeouts don't
  -- skew the SLO). Stored as integer milliseconds.
  latency_p50_ms INT UNSIGNED NULL,
  latency_p95_ms INT UNSIGNED NULL,
  latency_p99_ms INT UNSIGNED NULL,
  latency_max_ms INT UNSIGNED NULL,
  computed_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_rollup_bucket (monitor_id, region, hour_bucket),
  KEY idx_rollup_monitor_hour (monitor_id, hour_bucket),
  CONSTRAINT fk_rollup_monitor FOREIGN KEY (monitor_id) REFERENCES monitors(id)
    ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- @DOWN

DROP TABLE IF EXISTS monitor_hourly_rollup;
