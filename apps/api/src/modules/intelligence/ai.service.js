'use strict';

const { db } = require('../../db');
const ApiError = require('../../utils/ApiError');
const logger = require('../../utils/logger');
const { generatePublicId } = require('../../utils/ids');
const { getProvider } = require('./aiProvider');

/**
 * AI analysis orchestration.
 *
 * `analyzeIncident(incidentId)` loads the last K failing check results +
 * failed-assertion rows for the incident's monitor, calls the active
 * provider, and persists one row into `ai_analyses`. Idempotency: callers
 * should check the `ai_analyses` table for an existing 'completed' row
 * before invoking — or use `ensureAnalysis` which does both.
 *
 * `getLatestForIncident(incidentId)` fetches the most recent completed
 * analysis for display on the incident detail page.
 */

const RECENT_CHECKS_LIMIT = 10;

async function analyzeIncident(incidentId) {
  const [incidentRows] = await db.query(
    `SELECT i.id, i.public_id, i.organization_id, i.monitor_id, i.title,
            i.started_at, i.last_triggered_at,
            m.expected_status_min, m.expected_status_max
     FROM incidents i LEFT JOIN monitors m ON m.id = i.monitor_id
     WHERE i.id = ? LIMIT 1`,
    [incidentId]
  );
  const incident = incidentRows[0];
  if (!incident) throw ApiError.notFound('Incident not found');
  if (!incident.monitor_id) {
    // Flow-level incident: use flow step results instead of monitor checks.
    return analyzeFlowIncident(incident);
  }

  const [checkRows] = await db.query(
    `SELECT status, http_status, latency_ms, error_code,
            cert_expires_at, failed_assertions, checked_at
     FROM monitor_check_results
     WHERE monitor_id = ? AND (status <> 'success' OR failed_assertions IS NOT NULL)
     ORDER BY id DESC
     LIMIT ?`,
    [incident.monitor_id, RECENT_CHECKS_LIMIT]
  );
  const [assertionRows] = await db.query(
    `SELECT failed_assertions FROM monitor_check_results
     WHERE monitor_id = ? AND failed_assertions IS NOT NULL
     ORDER BY id DESC LIMIT ?`,
    [incident.monitor_id, RECENT_CHECKS_LIMIT]
  );

  return persistAnalysis(incident, checkRows, assertionRows);
}

async function analyzeFlowIncident(incident) {
  // Reuse the step-result history for the flow if present in the incident's org.
  const [stepRows] = await db.query(
    `SELECT fsr.status, fsr.http_status, fsr.latency_ms, fsr.error_code,
            fsr.failed_assertions, fsr.created_at AS checked_at
     FROM flow_step_results fsr
     JOIN flow_check_results fcr ON fcr.id = fsr.flow_check_id
     WHERE fcr.organization_id = ? AND fcr.flow_id = (
       SELECT flow_id FROM incidents WHERE id = ?
     )
     ORDER BY fsr.id DESC LIMIT ?`,
    [incident.organization_id, incident.id, RECENT_CHECKS_LIMIT]
  );
  return persistAnalysis(incident, stepRows, stepRows);
}

async function persistAnalysis(incident, checks, assertions) {
  const provider = getProvider();
  if (!provider) {
    logger.info('AI analysis skipped (provider=none)', { incidentId: incident.id });
    return null;
  }

  const publicId = generatePublicId();
  const [insert] = await db.query(
    `INSERT INTO ai_analyses
       (public_id, organization_id, incident_id, status, provider, model,
        prompt_version, started_at)
     VALUES (?, ?, ?, 'processing', ?, ?, ?, UTC_TIMESTAMP(3))`,
    [
      publicId,
      incident.organization_id,
      incident.id,
      provider.name,
      provider.model,
      provider.promptVersion,
    ]
  );
  const analysisId = insert.insertId;

  try {
    const result = await provider.analyze({ incident, checks, assertions });
    await db.query(
      `UPDATE ai_analyses
         SET status = 'completed',
             summary = ?,
             hypotheses = ?,
             evidence_refs = ?,
             confidence = ?,
             completed_at = UTC_TIMESTAMP(3)
       WHERE id = ?`,
      [
        result.summary,
        JSON.stringify(result.hypotheses || []),
        JSON.stringify(result.evidenceRefs || []),
        result.confidence ?? null,
        analysisId,
      ]
    );
    logger.info('AI analysis complete', {
      incidentId: incident.id,
      analysisId,
      provider: provider.name,
      confidence: result.confidence,
    });
    return { id: publicId, ...result };
  } catch (error) {
    await db.query(
      `UPDATE ai_analyses SET status = 'failed', error_code = ?,
         completed_at = UTC_TIMESTAMP(3) WHERE id = ?`,
      [truncate(error?.message || String(error), 80), analysisId]
    );
    logger.error('AI analysis failed', { incidentId: incident.id, message: error.message });
    return null;
  }
}

async function getLatestForIncident(incidentId) {
  const [rows] = await db.query(
    `SELECT public_id, status, provider, model, prompt_version,
            summary, hypotheses, evidence_refs, confidence, created_at, completed_at
     FROM ai_analyses
     WHERE incident_id = ? AND status = 'completed'
     ORDER BY id DESC LIMIT 1`,
    [incidentId]
  );
  if (rows.length === 0) return null;
  const r = rows[0];
  return {
    id: r.public_id,
    status: r.status,
    provider: r.provider,
    model: r.model,
    promptVersion: r.prompt_version,
    summary: r.summary,
    hypotheses: parseJson(r.hypotheses) || [],
    evidenceRefs: parseJson(r.evidence_refs) || [],
    confidence: r.confidence == null ? null : Number(r.confidence),
    createdAt: r.created_at,
    completedAt: r.completed_at,
  };
}

/**
 * Compute an analysis only if one doesn't already exist. Used by the
 * incident lifecycle to attach an analysis on incident open without
 * duplicating work on subsequent evaluations.
 */
async function ensureAnalysis(incidentId) {
  const existing = await getLatestForIncident(incidentId);
  if (existing) return existing;
  return analyzeIncident(incidentId);
}

function parseJson(v) {
  if (v == null) return null;
  if (typeof v === 'object') return v;
  try {
    return JSON.parse(v);
  } catch (_e) {
    return null;
  }
}

function truncate(s, n) {
  if (!s) return null;
  return s.length > n ? s.slice(0, n) : s;
}

module.exports = { analyzeIncident, ensureAnalysis, getLatestForIncident };
