-- Phase 16 — Onboarding at Scale.
--
-- Adds:
--   * maintenance_windows table (org-scoped; optional project / monitor scope)
--
-- Maintenance windows suppress incident creation + notification dispatch for
-- their scope during [start_at, end_at]. A NULL scope means the window applies
-- to the whole organization. Project-only scope applies to every monitor in
-- that project. Monitor-only scope applies only to that monitor.
--
-- Scope precedence is OR at evaluation time (any match = suppressed).

-- @UP

CREATE TABLE maintenance_windows (
  id BIGINT UNSIGNED PRIMARY KEY AUTO_INCREMENT,
  public_id CHAR(26) NOT NULL UNIQUE,
  organization_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NULL,
  monitor_id BIGINT UNSIGNED NULL,
  reason VARCHAR(255) NOT NULL,
  start_at DATETIME(3) NOT NULL,
  end_at DATETIME(3) NOT NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
    ON UPDATE CURRENT_TIMESTAMP(3),
  KEY idx_mw_org_active (organization_id, start_at, end_at),
  KEY idx_mw_project (project_id),
  KEY idx_mw_monitor (monitor_id),
  CONSTRAINT fk_mw_org FOREIGN KEY (organization_id) REFERENCES organizations(id)
    ON DELETE CASCADE,
  CONSTRAINT fk_mw_project FOREIGN KEY (project_id) REFERENCES projects(id)
    ON DELETE CASCADE,
  CONSTRAINT fk_mw_monitor FOREIGN KEY (monitor_id) REFERENCES monitors(id)
    ON DELETE CASCADE,
  CONSTRAINT fk_mw_creator FOREIGN KEY (created_by) REFERENCES users(id)
    ON DELETE SET NULL,
  CONSTRAINT chk_mw_range CHECK (end_at > start_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- @DOWN

DROP TABLE IF EXISTS maintenance_windows;
