'use strict';

const { db } = require('../../db');
const ApiError = require('../../utils/ApiError');
const logger = require('../../utils/logger');
const { generatePublicId } = require('../../utils/ids');
const { paginated } = require('../../utils/pagination');
const { requireProjectInOrg } = require('../projects/projects.service');

/**
 * Maintenance windows suppress incident creation and notification dispatch
 * for the scope they target, within [start_at, end_at] (UTC, DATETIME(3)).
 *
 * Scope precedence is OR-based:
 *   - A monitor-scoped window suppresses that monitor only.
 *   - A project-scoped window suppresses every monitor in that project.
 *   - An org-scoped window (project_id=NULL AND monitor_id=NULL) suppresses
 *     every monitor in the organization.
 *
 * Multiple overlapping windows are allowed; a monitor is suppressed if any
 * window matches.
 */

function toPublic(row) {
  return {
    id: row.public_id,
    organizationId: row.organization_id,
    projectId: row.project_public_id ?? null,
    monitorId: row.monitor_public_id ?? null,
    reason: row.reason,
    startAt: row.start_at,
    endAt: row.end_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Returns true if the incident belongs to a monitor currently suppressed by
 * an active maintenance window. Looks up the owning project + monitor from
 * the incident row so callers don't need to pass them.
 */
async function isIncidentSuppressed(incidentId) {
  const [rows] = await db.query(
    `SELECT organization_id, project_id, monitor_id FROM incidents WHERE id = ? LIMIT 1`,
    [incidentId]
  );
  if (rows.length === 0) return false;
  const inc = rows[0];
  return isMonitorSuppressed({
    organizationId: inc.organization_id,
    projectId: inc.project_id,
    monitorId: inc.monitor_id,
  });
}

/**
 * Returns true if the monitor is covered by any active maintenance window.
 * `monitorId` is the internal integer id, not the public_id. Pass an optional
 * MySQL connection when calling from inside a transaction so the query uses
 * the same connection (avoids pool starvation under concurrent evaluations).
 */
async function isMonitorSuppressed({ organizationId, projectId, monitorId }, conn = db) {
  const [rows] = await conn.query(
    `SELECT 1 FROM maintenance_windows
     WHERE organization_id = ?
       AND start_at <= UTC_TIMESTAMP(3)
       AND end_at   >  UTC_TIMESTAMP(3)
       AND (
         (monitor_id IS NULL AND project_id IS NULL)
         OR monitor_id = ?
         OR (monitor_id IS NULL AND project_id = ?)
       )
     LIMIT 1`,
    [organizationId, monitorId || 0, projectId || 0]
  );
  return rows.length > 0;
}

async function list(organizationId, pagination) {
  const [countRows] = await db.query(
    'SELECT COUNT(*) AS total FROM maintenance_windows WHERE organization_id = ?',
    [organizationId]
  );
  const total = countRows[0].total;
  const [rows] = await db.query(
    `SELECT mw.*, p.public_id AS project_public_id, m.public_id AS monitor_public_id
     FROM maintenance_windows mw
     LEFT JOIN projects p ON p.id = mw.project_id
     LEFT JOIN monitors m ON m.id = mw.monitor_id
     WHERE mw.organization_id = ?
     ORDER BY mw.start_at DESC
     LIMIT ? OFFSET ?`,
    [organizationId, pagination.limit, pagination.offset]
  );
  return paginated(rows.map(toPublic), pagination, total);
}

async function getById(organizationId, publicId) {
  const [rows] = await db.query(
    `SELECT mw.*, p.public_id AS project_public_id, m.public_id AS monitor_public_id
     FROM maintenance_windows mw
     LEFT JOIN projects p ON p.id = mw.project_id
     LEFT JOIN monitors m ON m.id = mw.monitor_id
     WHERE mw.organization_id = ? AND mw.public_id = ?`,
    [organizationId, publicId]
  );
  if (rows.length === 0) throw ApiError.notFound('Maintenance window not found');
  return toPublic(rows[0]);
}

async function create(organizationId, userId, input) {
  const { reason, startAt, endAt, projectId, monitorId } = input;
  const start = new Date(startAt);
  const end = new Date(endAt);
  if (end <= start) {
    throw ApiError.badRequest('endAt must be after startAt');
  }

  let projectInternalId = null;
  let monitorInternalId = null;

  if (projectId) {
    const project = await requireProjectInOrg(organizationId, projectId);
    projectInternalId = project.id;
  }
  if (monitorId) {
    // Only look up the monitor row — ownership goes through org id alone,
    // since a scoped project may be absent (monitor-level windows).
    const [rows] = await db.query(
      `SELECT id, project_id FROM monitors WHERE public_id = ? AND organization_id = ? LIMIT 1`,
      [monitorId, organizationId]
    );
    if (rows.length === 0) throw ApiError.notFound('Monitor not found');
    monitorInternalId = rows[0].id;
    if (projectInternalId === null) projectInternalId = rows[0].project_id;
  }

  const publicId = generatePublicId();
  await db.query(
    `INSERT INTO maintenance_windows
       (public_id, organization_id, project_id, monitor_id, reason,
        start_at, end_at, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      publicId,
      organizationId,
      projectInternalId,
      monitorInternalId,
      reason,
      toMysqlDatetime(start),
      toMysqlDatetime(end),
      userId || null,
    ]
  );
  logger.info('Maintenance window created', {
    organizationId,
    publicId,
    projectId: projectInternalId,
    monitorId: monitorInternalId,
  });
  return getById(organizationId, publicId);
}

async function update(organizationId, publicId, input) {
  const existing = await getById(organizationId, publicId);
  const next = {
    reason: input.reason ?? existing.reason,
    startAt: input.startAt ? new Date(input.startAt) : new Date(existing.startAt),
    endAt: input.endAt ? new Date(input.endAt) : new Date(existing.endAt),
  };
  if (next.endAt <= next.startAt) {
    throw ApiError.badRequest('endAt must be after startAt');
  }
  await db.query(
    `UPDATE maintenance_windows
     SET reason = ?, start_at = ?, end_at = ?
     WHERE organization_id = ? AND public_id = ?`,
    [next.reason, toMysqlDatetime(next.startAt), toMysqlDatetime(next.endAt), organizationId, publicId]
  );
  return getById(organizationId, publicId);
}

async function remove(organizationId, publicId) {
  // getById throws 404 if missing.
  await getById(organizationId, publicId);
  await db.query(
    'DELETE FROM maintenance_windows WHERE organization_id = ? AND public_id = ?',
    [organizationId, publicId]
  );
  logger.info('Maintenance window deleted', { organizationId, publicId });
}

function toMysqlDatetime(d) {
  const iso = (d instanceof Date ? d : new Date(d)).toISOString();
  return iso.slice(0, 23).replace('T', ' ');
}

module.exports = {
  isMonitorSuppressed,
  isIncidentSuppressed,
  list,
  getById,
  create,
  update,
  remove,
};
