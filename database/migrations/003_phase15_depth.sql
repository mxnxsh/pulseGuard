-- Phase 15 — Request/Response Depth.
--
-- Adds:
--   * PUT/PATCH/DELETE/OPTIONS to monitors.method
--   * monitors.request_body (inline, up to 16MB; app caps at 256KB)
--   * secrets table (org-scoped, AES-256-GCM encrypted at rest)
--   * monitor_assertions child table (status / response_time_ms / header /
--     json_path / body_contains / body_regex)
--   * monitor_check_results capture fields: response_headers, response_body_preview,
--     response_size_bytes, cert_expires_at, failed_assertions
--
-- Notes:
--   * All added columns are nullable so the migration is non-breaking for the
--     Phase 14 schema.
--   * The existing request_body_ref VARCHAR(512) is kept untouched; it stays
--     reserved for a future external-blob store (large bodies).

-- @UP

ALTER TABLE monitors
  MODIFY COLUMN method ENUM('GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS')
    NOT NULL DEFAULT 'GET',
  ADD COLUMN request_body MEDIUMTEXT NULL AFTER request_body_ref;

CREATE TABLE secrets (
  id BIGINT UNSIGNED PRIMARY KEY AUTO_INCREMENT,
  organization_id BIGINT UNSIGNED NOT NULL,
  name VARCHAR(64) NOT NULL,
  -- The ciphertext + 12-byte nonce + 16-byte auth tag live together in one
  -- VARBINARY column. Layout: nonce(12) || auth_tag(16) || ciphertext(N).
  -- VARBINARY(4096) accommodates secrets up to ~4KB of plaintext comfortably.
  encrypted_value VARBINARY(4096) NOT NULL,
  -- Short, non-sensitive description so operators can distinguish secrets
  -- without seeing their values.
  description VARCHAR(255) NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
    ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_secret_org_name (organization_id, name),
  CONSTRAINT fk_secret_org FOREIGN KEY (organization_id) REFERENCES organizations(id)
    ON DELETE CASCADE,
  CONSTRAINT fk_secret_creator FOREIGN KEY (created_by) REFERENCES users(id)
    ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE monitor_assertions (
  id BIGINT UNSIGNED PRIMARY KEY AUTO_INCREMENT,
  monitor_id BIGINT UNSIGNED NOT NULL,
  -- status           : HTTP status code (compared with operator)
  -- response_time_ms : latency SLO (compared with operator)
  -- header           : response header; target = header name (case-insensitive)
  -- json_path        : parsed JSON body; target = path like $.data.id
  -- body_contains    : raw body substring match
  -- body_regex       : raw body JS regex match
  type ENUM('status','response_time_ms','header','json_path','body_contains','body_regex') NOT NULL,
  target VARCHAR(255) NULL,
  -- Operators valid per type (validated in app):
  -- eq/ne                        → all types
  -- gt/gte/lt/lte                → status, response_time_ms, json_path (numeric)
  -- contains/not_contains        → header, json_path (string), body_contains
  -- matches/not_matches          → header, json_path (string), body_regex
  -- in_range                     → status, response_time_ms (expected = "min,max")
  operator ENUM('eq','ne','gt','gte','lt','lte','contains','not_contains','matches','not_matches','in_range') NOT NULL,
  expected TEXT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_assertion_monitor (monitor_id),
  CONSTRAINT fk_assertion_monitor FOREIGN KEY (monitor_id) REFERENCES monitors(id)
    ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE monitor_check_results
  ADD COLUMN response_headers JSON NULL AFTER error_code,
  ADD COLUMN response_body_preview MEDIUMTEXT NULL AFTER response_headers,
  ADD COLUMN response_size_bytes INT UNSIGNED NULL AFTER response_body_preview,
  ADD COLUMN cert_expires_at DATETIME(3) NULL AFTER response_size_bytes,
  -- JSON array of {assertionId, type, reason}. NULL when no assertions failed.
  ADD COLUMN failed_assertions JSON NULL AFTER cert_expires_at;

-- @DOWN

ALTER TABLE monitor_check_results
  DROP COLUMN failed_assertions,
  DROP COLUMN cert_expires_at,
  DROP COLUMN response_size_bytes,
  DROP COLUMN response_body_preview,
  DROP COLUMN response_headers;

DROP TABLE IF EXISTS monitor_assertions;
DROP TABLE IF EXISTS secrets;

ALTER TABLE monitors
  DROP COLUMN request_body,
  MODIFY COLUMN method ENUM('GET','HEAD','POST') NOT NULL DEFAULT 'GET';
