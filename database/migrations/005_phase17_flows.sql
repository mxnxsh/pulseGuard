-- Phase 17 — Flows & Pre-Request Scripting.
--
-- A FLOW is a multi-step monitored sequence (e.g. login → extract token →
-- call protected endpoint). Each step is a single HTTP request with its own
-- assertions and optional pre-request script. Scripts run in a sandboxed JS
-- context, can read/write cross-step variables via `vars`, and can call
-- cryptographic helpers to sign/encrypt payloads.
--
-- Tables:
--   flows                   — one row per flow definition (org + project scoped)
--   flow_steps              — ordered steps inside a flow
--   flow_step_assertions    — per-step assertions (same shape as monitor_assertions)
--   flow_check_results      — one row per flow run (rolls up step outcomes)
--   flow_step_results       — one row per step inside a run

-- @UP

CREATE TABLE flows (
  id BIGINT UNSIGNED PRIMARY KEY AUTO_INCREMENT,
  public_id CHAR(26) NOT NULL UNIQUE,
  organization_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  name VARCHAR(160) NOT NULL,
  -- Schedule state mirrors monitors so the same scheduler can claim flows.
  status ENUM('active','paused','disabled') NOT NULL DEFAULT 'active',
  interval_seconds INT UNSIGNED NOT NULL DEFAULT 300,
  timeout_ms INT UNSIGNED NOT NULL DEFAULT 30000,
  next_run_at DATETIME(3) NULL,
  last_run_at DATETIME(3) NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
    ON UPDATE CURRENT_TIMESTAMP(3),
  KEY idx_flow_due (status, next_run_at),
  KEY idx_flow_project (project_id),
  CONSTRAINT fk_flow_org FOREIGN KEY (organization_id) REFERENCES organizations(id)
    ON DELETE CASCADE,
  CONSTRAINT fk_flow_project FOREIGN KEY (project_id) REFERENCES projects(id)
    ON DELETE CASCADE,
  CONSTRAINT fk_flow_creator FOREIGN KEY (created_by) REFERENCES users(id)
    ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE flow_steps (
  id BIGINT UNSIGNED PRIMARY KEY AUTO_INCREMENT,
  flow_id BIGINT UNSIGNED NOT NULL,
  step_order INT UNSIGNED NOT NULL,
  name VARCHAR(160) NOT NULL,
  method ENUM('GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS') NOT NULL DEFAULT 'GET',
  url TEXT NOT NULL,
  request_headers JSON NULL,
  request_body MEDIUMTEXT NULL,
  -- Expected status range per step (default 200..299).
  expected_status_min SMALLINT UNSIGNED NOT NULL DEFAULT 200,
  expected_status_max SMALLINT UNSIGNED NOT NULL DEFAULT 299,
  -- Optional sandboxed JS run before the request. Receives `vars`, `secrets`,
  -- `crypto`, `uid`, `time`. May mutate `vars` and `request.headers/body/url`
  -- via the exposed `request` object; mutations are applied before send.
  pre_script MEDIUMTEXT NULL,
  -- Variable extractions executed AFTER the response is received. JSON object:
  --   { "name": { "source": "body"|"header", "path": "$.token" | "x-trace-id",
  --               "tainted": false } }
  -- Extracted values are accessible to later steps as ${{steps.N.name}} or
  -- ${{steps.<step_name>.name}}.
  extract_vars JSON NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_flow_step_order (flow_id, step_order),
  KEY idx_flow_step_flow (flow_id),
  CONSTRAINT fk_flow_step_flow FOREIGN KEY (flow_id) REFERENCES flows(id)
    ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE flow_step_assertions (
  id BIGINT UNSIGNED PRIMARY KEY AUTO_INCREMENT,
  flow_step_id BIGINT UNSIGNED NOT NULL,
  type ENUM('status','response_time_ms','header','json_path','body_contains','body_regex') NOT NULL,
  target VARCHAR(255) NULL,
  operator ENUM('eq','ne','gt','gte','lt','lte','contains','not_contains','matches','not_matches','in_range') NOT NULL,
  expected TEXT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_fsa_step (flow_step_id),
  CONSTRAINT fk_fsa_step FOREIGN KEY (flow_step_id) REFERENCES flow_steps(id)
    ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE flow_check_results (
  id BIGINT UNSIGNED PRIMARY KEY AUTO_INCREMENT,
  organization_id BIGINT UNSIGNED NOT NULL,
  flow_id BIGINT UNSIGNED NOT NULL,
  check_id CHAR(26) NOT NULL UNIQUE,
  status ENUM('success','failure','timeout','error') NOT NULL,
  -- Which step failed (1-indexed by step_order), if any.
  failed_step_order INT UNSIGNED NULL,
  failure_reason VARCHAR(500) NULL,
  total_latency_ms INT UNSIGNED NULL,
  checked_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_fcr_flow_time (flow_id, checked_at),
  KEY idx_fcr_org_time (organization_id, checked_at),
  CONSTRAINT fk_fcr_org FOREIGN KEY (organization_id) REFERENCES organizations(id)
    ON DELETE CASCADE,
  CONSTRAINT fk_fcr_flow FOREIGN KEY (flow_id) REFERENCES flows(id)
    ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE flow_step_results (
  id BIGINT UNSIGNED PRIMARY KEY AUTO_INCREMENT,
  flow_check_id BIGINT UNSIGNED NOT NULL,
  flow_step_id BIGINT UNSIGNED NOT NULL,
  step_order INT UNSIGNED NOT NULL,
  status ENUM('success','failure','timeout','error','skipped') NOT NULL,
  http_status SMALLINT UNSIGNED NULL,
  latency_ms INT UNSIGNED NULL,
  error_code VARCHAR(60) NULL,
  response_headers JSON NULL,
  response_body_preview MEDIUMTEXT NULL,
  response_size_bytes INT UNSIGNED NULL,
  extracted_vars JSON NULL,
  failed_assertions JSON NULL,
  script_log JSON NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_fsr_check (flow_check_id),
  CONSTRAINT fk_fsr_check FOREIGN KEY (flow_check_id) REFERENCES flow_check_results(id)
    ON DELETE CASCADE,
  CONSTRAINT fk_fsr_step FOREIGN KEY (flow_step_id) REFERENCES flow_steps(id)
    ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Extend incidents to optionally scope to a flow (monitor_id stays NULL in
-- that case). UNIQUE (org, dedupe_key, status) still prevents duplicates
-- since the dedupe_key will embed the flow id.
ALTER TABLE incidents
  ADD COLUMN flow_id BIGINT UNSIGNED NULL AFTER monitor_id,
  ADD KEY idx_incident_flow (flow_id),
  ADD CONSTRAINT fk_incident_flow FOREIGN KEY (flow_id) REFERENCES flows(id)
    ON DELETE CASCADE;

-- @DOWN

ALTER TABLE incidents
  DROP FOREIGN KEY fk_incident_flow,
  DROP KEY idx_incident_flow,
  DROP COLUMN flow_id;

DROP TABLE IF EXISTS flow_step_results;
DROP TABLE IF EXISTS flow_check_results;
DROP TABLE IF EXISTS flow_step_assertions;
DROP TABLE IF EXISTS flow_steps;
DROP TABLE IF EXISTS flows;
