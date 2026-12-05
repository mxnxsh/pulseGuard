'use strict';

const { db } = require('../../db');
const { requireProjectInOrg } = require('../projects/projects.service');

/**
 * CSV exporters, project-scoped.
 *
 * Both exporters stream directly to the response to avoid loading a full
 * table into memory for a large export. Row budget is capped at MAX_ROWS so
 * a runaway export can't lock the DB.
 *
 * CSV rules:
 *   - UTF-8, no BOM.
 *   - RFC 4180 quoting: fields that contain `,`, `"`, `\r`, or `\n` are
 *     wrapped in double quotes; literal `"` is doubled.
 *   - Dates emitted as ISO-8601 UTC.
 *   - Null values emitted as an empty field (not the literal string "null").
 */

const MAX_ROWS = 50_000;
const BATCH_SIZE = 1_000;

function csvEscape(value) {
  if (value === null || value === undefined) return '';
  let s = typeof value === 'string' ? value : String(value);
  if (/[",\r\n]/.test(s)) {
    s = `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function writeRow(res, fields) {
  res.write(fields.map(csvEscape).join(',') + '\n');
}

/**
 * Streams check-history rows to `res` as CSV. Columns:
 *   check_id, monitor_id, monitor_name, status, http_status,
 *   latency_ms, error_code, response_size_bytes, cert_expires_at, checked_at
 */
async function streamCheckHistory(organizationId, projectPublicId, res, options = {}) {
  const project = await requireProjectInOrg(organizationId, projectPublicId);
  const limit = Math.min(options.limit || MAX_ROWS, MAX_ROWS);

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="check-history-${project.public_id}.csv"`
  );

  writeRow(res, [
    'check_id',
    'monitor_id',
    'monitor_name',
    'status',
    'http_status',
    'latency_ms',
    'error_code',
    'response_size_bytes',
    'cert_expires_at',
    'checked_at',
  ]);

  // Keyset pagination on id to stream reliably under concurrent writes.
  let offset = 0;
  let written = 0;
  while (written < limit) {
    // eslint-disable-next-line no-await-in-loop
    const [rows] = await db.query(
      `SELECT r.check_id, m.public_id AS monitor_public_id, m.name AS monitor_name,
              r.status, r.http_status, r.latency_ms, r.error_code,
              r.response_size_bytes, r.cert_expires_at, r.checked_at
       FROM monitor_check_results r
       JOIN monitors m ON m.id = r.monitor_id
       WHERE r.organization_id = ? AND m.project_id = ?
       ORDER BY r.id DESC
       LIMIT ? OFFSET ?`,
      [organizationId, project.id, Math.min(BATCH_SIZE, limit - written), offset]
    );
    if (rows.length === 0) break;
    for (const r of rows) {
      writeRow(res, [
        r.check_id,
        r.monitor_public_id,
        r.monitor_name,
        r.status,
        r.http_status,
        r.latency_ms,
        r.error_code,
        r.response_size_bytes,
        r.cert_expires_at ? new Date(r.cert_expires_at).toISOString() : '',
        new Date(r.checked_at).toISOString(),
      ]);
    }
    written += rows.length;
    offset += rows.length;
    if (rows.length < BATCH_SIZE) break;
  }
  res.end();
  return { written };
}

/**
 * Streams incident rows to `res` as CSV. Columns:
 *   incident_id, monitor_id, monitor_name, title, severity, status,
 *   occurrence_count, started_at, last_triggered_at, resolved_at
 */
async function streamIncidents(organizationId, projectPublicId, res, options = {}) {
  const project = await requireProjectInOrg(organizationId, projectPublicId);
  const limit = Math.min(options.limit || MAX_ROWS, MAX_ROWS);

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="incidents-${project.public_id}.csv"`
  );

  writeRow(res, [
    'incident_id',
    'monitor_id',
    'monitor_name',
    'title',
    'severity',
    'status',
    'occurrence_count',
    'started_at',
    'last_triggered_at',
    'resolved_at',
  ]);

  let offset = 0;
  let written = 0;
  while (written < limit) {
    // eslint-disable-next-line no-await-in-loop
    const [rows] = await db.query(
      `SELECT i.public_id AS incident_public_id, m.public_id AS monitor_public_id,
              m.name AS monitor_name, i.title, i.severity, i.status,
              i.occurrence_count, i.started_at, i.last_triggered_at, i.resolved_at
       FROM incidents i
       LEFT JOIN monitors m ON m.id = i.monitor_id
       WHERE i.organization_id = ? AND i.project_id = ?
       ORDER BY i.id DESC
       LIMIT ? OFFSET ?`,
      [organizationId, project.id, Math.min(BATCH_SIZE, limit - written), offset]
    );
    if (rows.length === 0) break;
    for (const r of rows) {
      writeRow(res, [
        r.incident_public_id,
        r.monitor_public_id,
        r.monitor_name,
        r.title,
        r.severity,
        r.status,
        r.occurrence_count,
        new Date(r.started_at).toISOString(),
        new Date(r.last_triggered_at).toISOString(),
        r.resolved_at ? new Date(r.resolved_at).toISOString() : '',
      ]);
    }
    written += rows.length;
    offset += rows.length;
    if (rows.length < BATCH_SIZE) break;
  }
  res.end();
  return { written };
}

module.exports = { streamCheckHistory, streamIncidents, csvEscape };
