-- Phase 20 — Intelligence.
--
-- Changes:
--   * incidents.parent_incident_id — for related-incident grouping.
--   * monitors.anomaly_detection_enabled — opt-in anomaly detection per
--     monitor (default on for new monitors; migration leaves existing rows
--     opted-in because enabling alerts without warning is safer than missing
--     one).

-- @UP

ALTER TABLE incidents
  ADD COLUMN parent_incident_id BIGINT UNSIGNED NULL AFTER flow_id,
  ADD COLUMN cause VARCHAR(80) NULL AFTER severity,
  ADD KEY idx_incident_parent (parent_incident_id),
  ADD CONSTRAINT fk_incident_parent FOREIGN KEY (parent_incident_id)
    REFERENCES incidents(id) ON DELETE SET NULL;

ALTER TABLE monitors
  ADD COLUMN anomaly_detection_enabled BOOLEAN NOT NULL DEFAULT TRUE
    AFTER request_body;

-- @DOWN

ALTER TABLE monitors DROP COLUMN anomaly_detection_enabled;

ALTER TABLE incidents
  DROP FOREIGN KEY fk_incident_parent,
  DROP KEY idx_incident_parent,
  DROP COLUMN parent_incident_id,
  DROP COLUMN cause;
