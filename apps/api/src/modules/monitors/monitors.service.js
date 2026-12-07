'use strict';

const { db, withTransaction } = require('../../db');
const { env } = require('../../config/env');
const ApiError = require('../../utils/ApiError');
const logger = require('../../utils/logger');
const { generatePublicId } = require('../../utils/ids');
const { paginated } = require('../../utils/pagination');
const { assertSafeUrl, SsrfError } = require('../../utils/ssrf');
const { requireProjectInOrg } = require('../projects/projects.service');
const { enqueueCheck } = require('../../queues/checkQueue');

function toPublicMonitor(row, assertions = []) {
  return {
    id: row.public_id,
    name: row.name,
    url: row.target_url,
    method: row.method,
    intervalSeconds: row.interval_seconds,
    timeoutMs: row.timeout_ms,
    expectedStatusMin: row.expected_status_min,
    expectedStatusMax: row.expected_status_max,
    status: row.status,
    requestHeaders: row.request_headers ?? null,
    requestBody: row.request_body ?? null,
    regions: parseRegions(row.regions),
    assertions: assertions.map((a) => ({
      id: a.id,
      type: a.type,
      target: a.target,
      operator: a.operator,
      expected: a.expected,
    })),
    lastRunAt: row.last_run_at,
    nextRunAt: row.next_run_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseRegions(v) {
  if (v == null) return null;
  if (Array.isArray(v)) return v;
  if (typeof v === 'object') return v;
  try {
    return JSON.parse(v);
  } catch (_e) {
    return null;
  }
}

/**
 * Validates `regions` against the installation-configured region list. Returns
 * the sanitized array (de-duplicated, preserving order) or null when the input
 * was empty/null. Throws a 400 when an unknown region is referenced.
 */
function validateRegions(regions) {
  if (regions == null) return null;
  if (!Array.isArray(regions) || regions.length === 0) return null;
  const available = new Set(env.AVAILABLE_REGIONS);
  const dedup = [];
  for (const r of regions) {
    if (!available.has(r)) {
      throw ApiError.badRequest(
        `Unknown region "${r}". Available: ${env.AVAILABLE_REGIONS.join(', ')}`,
        { code: 'UNKNOWN_REGION' }
      );
    }
    if (!dedup.includes(r)) dedup.push(r);
  }
  return dedup;
}

async function loadAssertionsForMonitor(monitorId) {
  const [rows] = await db.query(
    `SELECT id, type, target, operator, expected
     FROM monitor_assertions WHERE monitor_id = ? ORDER BY id`,
    [monitorId]
  );
  return rows;
}

async function replaceAssertions(conn, monitorId, assertions) {
  await conn.query('DELETE FROM monitor_assertions WHERE monitor_id = ?', [monitorId]);
  if (!assertions || assertions.length === 0) return;
  const values = [];
  const placeholders = [];
  for (const a of assertions) {
    placeholders.push('(?, ?, ?, ?, ?)');
    values.push(monitorId, a.type, a.target ?? null, a.operator, a.expected);
  }
  await conn.query(
    `INSERT INTO monitor_assertions (monitor_id, type, target, operator, expected)
     VALUES ${placeholders.join(', ')}`,
    values
  );
}

/**
 * Validates a monitor target URL, translating SSRF failures into a 400.
 * @param {string} url
 */
async function validateTarget(url) {
  try {
    await assertSafeUrl(url);
  } catch (error) {
    if (error instanceof SsrfError) {
      throw ApiError.badRequest(`Unsafe monitor target: ${error.message}`, {
        code: 'UNSAFE_TARGET',
      });
    }
    throw error;
  }
}

/**
 * Loads a monitor by public_id constrained to org + project (the ownership
 * boundary). Throws 404 otherwise.
 */
async function requireMonitor(organizationId, projectId, monitorPublicId) {
  const [rows] = await db.query(
    `SELECT * FROM monitors
     WHERE public_id = ? AND organization_id = ? AND project_id = ?`,
    [monitorPublicId, organizationId, projectId]
  );
  if (rows.length === 0) {
    throw ApiError.notFound('Monitor not found');
  }
  return rows[0];
}

async function list(organizationId, projectPublicId, pagination, filters = {}) {
  const project = await requireProjectInOrg(organizationId, projectPublicId);

  const where = ['organization_id = ?', 'project_id = ?'];
  const params = [organizationId, project.id];
  if (filters.status) {
    where.push('status = ?');
    params.push(filters.status);
  }
  const whereSql = where.join(' AND ');

  const [countRows] = await db.query(
    `SELECT COUNT(*) AS total FROM monitors WHERE ${whereSql}`,
    params
  );
  const total = countRows[0].total;

  const [rows] = await db.query(
    `SELECT * FROM monitors WHERE ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`,
    [...params, pagination.limit, pagination.offset]
  );
  return paginated(rows.map((r) => toPublicMonitor(r)), pagination, total);
}

async function getById(organizationId, projectPublicId, monitorPublicId) {
  const project = await requireProjectInOrg(organizationId, projectPublicId);
  const row = await requireMonitor(organizationId, project.id, monitorPublicId);
  const assertions = await loadAssertionsForMonitor(row.id);
  return toPublicMonitor(row, assertions);
}

async function create(organizationId, projectPublicId, input) {
  const project = await requireProjectInOrg(organizationId, projectPublicId);

  // Enforce per-project quota.
  const [countRows] = await db.query(
    'SELECT COUNT(*) AS total FROM monitors WHERE project_id = ?',
    [project.id]
  );
  if (countRows[0].total >= env.MONITOR_MAX_PER_PROJECT) {
    throw ApiError.badRequest(
      `Project monitor limit reached (${env.MONITOR_MAX_PER_PROJECT})`,
      { code: 'MONITOR_QUOTA_EXCEEDED' }
    );
  }

  await validateTarget(input.url);
  const regions = validateRegions(input.regions);

  const publicId = generatePublicId();
  await withTransaction(async (conn) => {
    const [result] = await conn.query(
      `INSERT INTO monitors
         (public_id, organization_id, project_id, name, target_url, method,
          interval_seconds, timeout_ms, expected_status_min, expected_status_max,
          request_headers, request_body, regions, status, next_run_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', UTC_TIMESTAMP(3))`,
      [
        publicId,
        organizationId,
        project.id,
        input.name,
        input.url,
        input.method,
        input.intervalSeconds,
        input.timeoutMs,
        input.expectedStatusMin,
        input.expectedStatusMax,
        input.requestHeaders ? JSON.stringify(input.requestHeaders) : null,
        input.requestBody ?? null,
        regions ? JSON.stringify(regions) : null,
      ]
    );
    if (input.assertions && input.assertions.length > 0) {
      await replaceAssertions(conn, result.insertId, input.assertions);
    }
    logger.info('Monitor created', {
      organizationId,
      projectId: project.id,
      monitorId: result.insertId,
      assertions: input.assertions?.length || 0,
    });
  });
  return getById(organizationId, projectPublicId, publicId);
}

async function update(organizationId, projectPublicId, monitorPublicId, input) {
  const project = await requireProjectInOrg(organizationId, projectPublicId);
  const monitor = await requireMonitor(organizationId, project.id, monitorPublicId);

  if (input.url !== undefined && input.url !== monitor.target_url) {
    await validateTarget(input.url);
  }

  // Regions: null/undefined = unchanged; array = replace wholesale.
  const regionsForUpdate =
    input.regions === undefined ? undefined : validateRegions(input.regions);

  // Cross-field guard when only one bound is supplied.
  const nextMin = input.expectedStatusMin ?? monitor.expected_status_min;
  const nextMax = input.expectedStatusMax ?? monitor.expected_status_max;
  if (nextMin > nextMax) {
    throw ApiError.badRequest('expectedStatusMin must be <= expectedStatusMax', {
      code: 'VALIDATION_ERROR',
    });
  }

  // If the interval changes on an active monitor, re-arm next_run_at so the
  // new cadence takes effect promptly instead of waiting for the old interval.
  const intervalChanged =
    input.intervalSeconds !== undefined && input.intervalSeconds !== monitor.interval_seconds;
  const reArmSql = intervalChanged && monitor.status === 'active'
    ? ', next_run_at = UTC_TIMESTAMP(3)'
    : '';

  await withTransaction(async (conn) => {
    // Regions column: when the caller explicitly passed `regions`, we build a
    // literal JSON value; otherwise leave the column untouched via COALESCE.
    const regionsParam =
      regionsForUpdate === undefined
        ? null
        : regionsForUpdate === null
          ? null
          : JSON.stringify(regionsForUpdate);
    const regionsColumn =
      regionsForUpdate === undefined
        ? 'regions'
        : regionsForUpdate === null
          ? 'NULL'
          : '?';
    const regionsParams =
      regionsForUpdate !== undefined && regionsForUpdate !== null ? [regionsParam] : [];

    await conn.query(
      `UPDATE monitors SET
         name = COALESCE(?, name),
         target_url = COALESCE(?, target_url),
         method = COALESCE(?, method),
         interval_seconds = COALESCE(?, interval_seconds),
         timeout_ms = COALESCE(?, timeout_ms),
         expected_status_min = COALESCE(?, expected_status_min),
         expected_status_max = COALESCE(?, expected_status_max),
         request_headers = COALESCE(?, request_headers),
         request_body = COALESCE(?, request_body),
         regions = ${regionsColumn}
         ${reArmSql}
       WHERE id = ?`,
      [
        input.name ?? null,
        input.url ?? null,
        input.method ?? null,
        input.intervalSeconds ?? null,
        input.timeoutMs ?? null,
        input.expectedStatusMin ?? null,
        input.expectedStatusMax ?? null,
        input.requestHeaders !== undefined ? JSON.stringify(input.requestHeaders) : null,
        input.requestBody ?? null,
        ...regionsParams,
        monitor.id,
      ]
    );
    // null = untouched, array (incl. empty) = replace wholesale.
    if (Array.isArray(input.assertions)) {
      await replaceAssertions(conn, monitor.id, input.assertions);
    }
  });
  return getById(organizationId, projectPublicId, monitorPublicId);
}

/**
 * Sets monitor status. Used by pause (paused) and resume (active).
 * Resuming re-arms scheduling by setting next_run_at to now; pausing/disabling
 * clears next_run_at so the scheduler ignores it (it also filters on status).
 */
async function setStatus(organizationId, projectPublicId, monitorPublicId, status) {
  const project = await requireProjectInOrg(organizationId, projectPublicId);
  const monitor = await requireMonitor(organizationId, project.id, monitorPublicId);
  if (status === 'active') {
    await db.query(
      'UPDATE monitors SET status = ?, next_run_at = UTC_TIMESTAMP(3) WHERE id = ?',
      [status, monitor.id]
    );
  } else {
    await db.query('UPDATE monitors SET status = ?, next_run_at = NULL WHERE id = ?', [
      status,
      monitor.id,
    ]);
  }
  return toPublicMonitor(await requireMonitor(organizationId, project.id, monitorPublicId));
}

async function remove(organizationId, projectPublicId, monitorPublicId) {
  const project = await requireProjectInOrg(organizationId, projectPublicId);
  const monitor = await requireMonitor(organizationId, project.id, monitorPublicId);
  await db.query('DELETE FROM monitors WHERE id = ?', [monitor.id]);
  logger.info('Monitor deleted', { organizationId, projectId: project.id, monitorId: monitor.id });
}

/**
 * Enqueues an on-demand check for a monitor. Ownership is enforced. Returns the
 * generated check id and whether it was actually enqueued (queue may be off).
 */
async function runNow(organizationId, projectPublicId, monitorPublicId) {
  const project = await requireProjectInOrg(organizationId, projectPublicId);
  const monitor = await requireMonitor(organizationId, project.id, monitorPublicId);
  const { checkId, enqueued } = await enqueueCheck({
    monitorId: monitor.id,
    organizationId,
  });
  return { checkId, enqueued };
}

/**
 * Resolves a monitor by its public id, constrained to (orgId, projectPublicId).
 * Enforces the same ownership boundary used elsewhere and returns the raw row
 * so callers (metrics, incidents, etc.) can rely on a single source of truth.
 * @returns {Promise<object>} raw monitor row
 */
async function resolveMonitor(organizationId, projectPublicId, monitorPublicId) {
  const project = await requireProjectInOrg(organizationId, projectPublicId);
  return requireMonitor(organizationId, project.id, monitorPublicId);
}

/**
 * Bulk operation: pause, resume, or delete multiple monitors in one request.
 * Ownership is enforced per id (unknown or cross-tenant ids are reported in
 * `failed` rather than aborting the batch). Returns per-id outcomes so the UI
 * can show a progress table.
 */
async function bulk(organizationId, projectPublicId, action, monitorIds) {
  if (!['pause', 'resume', 'delete'].includes(action)) {
    throw ApiError.badRequest(`Unknown bulk action: ${action}`);
  }
  if (!Array.isArray(monitorIds) || monitorIds.length === 0) {
    throw ApiError.badRequest('monitorIds must be a non-empty array');
  }
  const project = await requireProjectInOrg(organizationId, projectPublicId);

  // Load all referenced monitors at once, scoped to the project so other-
  // project ids become `not_found`.
  const placeholders = monitorIds.map(() => '?').join(',');
  const [rows] = await db.query(
    `SELECT id, public_id FROM monitors
     WHERE organization_id = ? AND project_id = ? AND public_id IN (${placeholders})`,
    [organizationId, project.id, ...monitorIds]
  );
  const byPublic = new Map(rows.map((r) => [r.public_id, r]));

  const succeeded = [];
  const failed = [];

  for (const publicId of monitorIds) {
    const monitor = byPublic.get(publicId);
    if (!monitor) {
      failed.push({ id: publicId, error: 'not_found' });
      continue;
    }
    try {
      if (action === 'pause') {
        await db.query(
          'UPDATE monitors SET status = ?, next_run_at = NULL WHERE id = ?',
          ['paused', monitor.id]
        );
      } else if (action === 'resume') {
        await db.query(
          'UPDATE monitors SET status = ?, next_run_at = UTC_TIMESTAMP(3) WHERE id = ?',
          ['active', monitor.id]
        );
      } else {
        await db.query('DELETE FROM monitors WHERE id = ?', [monitor.id]);
      }
      succeeded.push({ id: publicId });
    } catch (error) {
      failed.push({ id: publicId, error: error?.message || 'operation failed' });
    }
  }

  logger.info('Bulk monitor operation', {
    organizationId,
    projectId: project.id,
    action,
    succeeded: succeeded.length,
    failed: failed.length,
  });

  return { action, succeeded, failed, counts: { requested: monitorIds.length, succeeded: succeeded.length, failed: failed.length } };
}

module.exports = {
  list,
  getById,
  create,
  update,
  setStatus,
  remove,
  runNow,
  resolveMonitor,
  bulk,
};
