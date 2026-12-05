'use strict';

const { db, withTransaction } = require('../../db');
const ApiError = require('../../utils/ApiError');
const logger = require('../../utils/logger');
const { generatePublicId } = require('../../utils/ids');
const { paginated } = require('../../utils/pagination');
const { requireProjectInOrg } = require('../projects/projects.service');
const { enqueueCheck } = require('../../queues/checkQueue');

/**
 * Flows service — CRUD for multi-step flows.
 *
 * A flow is `{ name, intervalSeconds, timeoutMs, steps[] }` where each step
 * owns its own method/url/headers/body, optional `preScript`, optional
 * `extractVars`, and a child set of assertions.
 *
 * Writes use `withTransaction` so a step or assertion insert failing rolls
 * back the whole flow. Updates replace steps wholesale — in-place diff would
 * require stable identities the API doesn't expose, and a 25-step cap keeps
 * wholesale replace cheap.
 */

function toPublicFlow(row, steps = []) {
  return {
    id: row.public_id,
    name: row.name,
    status: row.status,
    intervalSeconds: row.interval_seconds,
    timeoutMs: row.timeout_ms,
    lastRunAt: row.last_run_at,
    nextRunAt: row.next_run_at,
    steps: steps.map((s) => ({
      id: s.id,
      stepOrder: s.step_order,
      name: s.name,
      method: s.method,
      url: s.url,
      requestHeaders: parseJson(s.request_headers),
      requestBody: s.request_body,
      expectedStatusMin: s.expected_status_min,
      expectedStatusMax: s.expected_status_max,
      preScript: s.pre_script,
      extractVars: parseJson(s.extract_vars),
      assertions: (s.assertions || []).map((a) => ({
        id: a.id,
        type: a.type,
        target: a.target,
        operator: a.operator,
        expected: a.expected,
      })),
    })),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseJson(v) {
  if (v == null) return null;
  if (typeof v === 'object') return v;
  try {
    return JSON.parse(v);
  } catch (_error) {
    return null;
  }
}

async function requireFlow(organizationId, projectId, flowPublicId) {
  const [rows] = await db.query(
    `SELECT * FROM flows WHERE public_id = ? AND organization_id = ? AND project_id = ?`,
    [flowPublicId, organizationId, projectId]
  );
  if (rows.length === 0) throw ApiError.notFound('Flow not found');
  return rows[0];
}

async function loadStepsWithAssertions(flowId) {
  const [steps] = await db.query(
    `SELECT id, step_order, name, method, url, request_headers, request_body,
            expected_status_min, expected_status_max, pre_script, extract_vars
     FROM flow_steps WHERE flow_id = ? ORDER BY step_order ASC`,
    [flowId]
  );
  if (steps.length === 0) return [];
  const stepIds = steps.map((s) => s.id);
  const placeholders = stepIds.map(() => '?').join(',');
  const [assertions] = await db.query(
    `SELECT id, flow_step_id, type, target, operator, expected
     FROM flow_step_assertions WHERE flow_step_id IN (${placeholders}) ORDER BY id`,
    stepIds
  );
  const byStep = new Map(stepIds.map((id) => [id, []]));
  for (const a of assertions) byStep.get(a.flow_step_id).push(a);
  for (const s of steps) s.assertions = byStep.get(s.id) || [];
  return steps;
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

  const [countRows] = await db.query(`SELECT COUNT(*) AS total FROM flows WHERE ${whereSql}`, params);
  const total = countRows[0].total;

  const [rows] = await db.query(
    `SELECT * FROM flows WHERE ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`,
    [...params, pagination.limit, pagination.offset]
  );
  return paginated(rows.map((r) => toPublicFlow(r, [])), pagination, total);
}

async function getById(organizationId, projectPublicId, flowPublicId) {
  const project = await requireProjectInOrg(organizationId, projectPublicId);
  const row = await requireFlow(organizationId, project.id, flowPublicId);
  const steps = await loadStepsWithAssertions(row.id);
  return toPublicFlow(row, steps);
}

async function create(organizationId, projectPublicId, userId, input) {
  const project = await requireProjectInOrg(organizationId, projectPublicId);
  const publicId = generatePublicId();

  await withTransaction(async (conn) => {
    const [result] = await conn.query(
      `INSERT INTO flows
         (public_id, organization_id, project_id, name, status,
          interval_seconds, timeout_ms, next_run_at, created_by)
       VALUES (?, ?, ?, ?, 'active', ?, ?, UTC_TIMESTAMP(3), ?)`,
      [
        publicId,
        organizationId,
        project.id,
        input.name,
        input.intervalSeconds,
        input.timeoutMs,
        userId || null,
      ]
    );
    await insertSteps(conn, result.insertId, input.steps);
    logger.info('Flow created', {
      organizationId,
      projectId: project.id,
      flowId: result.insertId,
      steps: input.steps.length,
    });
  });
  return getById(organizationId, projectPublicId, publicId);
}

async function update(organizationId, projectPublicId, flowPublicId, input) {
  const project = await requireProjectInOrg(organizationId, projectPublicId);
  const flow = await requireFlow(organizationId, project.id, flowPublicId);

  const intervalChanged =
    input.intervalSeconds !== undefined && input.intervalSeconds !== flow.interval_seconds;
  const reArmSql = intervalChanged && flow.status === 'active'
    ? ', next_run_at = UTC_TIMESTAMP(3)'
    : '';

  await withTransaction(async (conn) => {
    await conn.query(
      `UPDATE flows SET
         name = COALESCE(?, name),
         interval_seconds = COALESCE(?, interval_seconds),
         timeout_ms = COALESCE(?, timeout_ms)
         ${reArmSql}
       WHERE id = ?`,
      [
        input.name ?? null,
        input.intervalSeconds ?? null,
        input.timeoutMs ?? null,
        flow.id,
      ]
    );
    if (Array.isArray(input.steps)) {
      await conn.query('DELETE FROM flow_steps WHERE flow_id = ?', [flow.id]);
      await insertSteps(conn, flow.id, input.steps);
    }
  });
  return getById(organizationId, projectPublicId, flowPublicId);
}

async function insertSteps(conn, flowId, steps) {
  for (let i = 0; i < steps.length; i += 1) {
    const s = steps[i];
    const [res] = await conn.query(
      `INSERT INTO flow_steps
         (flow_id, step_order, name, method, url, request_headers, request_body,
          expected_status_min, expected_status_max, pre_script, extract_vars)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        flowId,
        i + 1,
        s.name,
        s.method,
        s.url,
        s.requestHeaders ? JSON.stringify(s.requestHeaders) : null,
        s.requestBody ?? null,
        s.expectedStatusMin,
        s.expectedStatusMax,
        s.preScript ?? null,
        s.extractVars ? JSON.stringify(s.extractVars) : null,
      ]
    );
    if (s.assertions && s.assertions.length > 0) {
      const values = [];
      const placeholders = [];
      for (const a of s.assertions) {
        placeholders.push('(?, ?, ?, ?, ?)');
        values.push(res.insertId, a.type, a.target ?? null, a.operator, a.expected);
      }
      await conn.query(
        `INSERT INTO flow_step_assertions (flow_step_id, type, target, operator, expected)
         VALUES ${placeholders.join(', ')}`,
        values
      );
    }
  }
}

async function setStatus(organizationId, projectPublicId, flowPublicId, status) {
  const project = await requireProjectInOrg(organizationId, projectPublicId);
  const flow = await requireFlow(organizationId, project.id, flowPublicId);
  if (status === 'active') {
    await db.query('UPDATE flows SET status = ?, next_run_at = UTC_TIMESTAMP(3) WHERE id = ?', [
      status,
      flow.id,
    ]);
  } else {
    await db.query('UPDATE flows SET status = ?, next_run_at = NULL WHERE id = ?', [
      status,
      flow.id,
    ]);
  }
  return getById(organizationId, projectPublicId, flowPublicId);
}

async function remove(organizationId, projectPublicId, flowPublicId) {
  const project = await requireProjectInOrg(organizationId, projectPublicId);
  const flow = await requireFlow(organizationId, project.id, flowPublicId);
  await db.query('DELETE FROM flows WHERE id = ?', [flow.id]);
  logger.info('Flow deleted', { organizationId, flowId: flow.id });
}

/**
 * Enqueue an on-demand flow run. Reuses the monitor check queue by tagging
 * the job with `kind: 'flow'` so the worker routes to the flow processor.
 */
async function runNow(organizationId, projectPublicId, flowPublicId) {
  const project = await requireProjectInOrg(organizationId, projectPublicId);
  const flow = await requireFlow(organizationId, project.id, flowPublicId);
  const { checkId, enqueued } = await enqueueCheck({
    kind: 'flow',
    flowId: flow.id,
    organizationId,
  });
  return { checkId, enqueued };
}

/**
 * Lists check results for a flow, most-recent first. Used by the UI's flow
 * detail page to show the history table.
 */
async function listCheckResults(organizationId, projectPublicId, flowPublicId, pagination) {
  const project = await requireProjectInOrg(organizationId, projectPublicId);
  const flow = await requireFlow(organizationId, project.id, flowPublicId);

  const [countRows] = await db.query(
    'SELECT COUNT(*) AS total FROM flow_check_results WHERE flow_id = ?',
    [flow.id]
  );
  const total = countRows[0].total;

  const [rows] = await db.query(
    `SELECT id, check_id, status, failed_step_order, failure_reason, total_latency_ms, checked_at
     FROM flow_check_results WHERE flow_id = ?
     ORDER BY id DESC LIMIT ? OFFSET ?`,
    [flow.id, pagination.limit, pagination.offset]
  );

  const checkIds = rows.map((r) => r.id);
  let stepsByCheck = new Map();
  if (checkIds.length > 0) {
    const placeholders = checkIds.map(() => '?').join(',');
    const [stepRows] = await db.query(
      `SELECT flow_check_id, step_order, status, http_status, latency_ms, error_code,
              response_size_bytes, extracted_vars, failed_assertions, script_log
       FROM flow_step_results WHERE flow_check_id IN (${placeholders})
       ORDER BY flow_check_id, step_order`,
      checkIds
    );
    stepsByCheck = new Map(checkIds.map((id) => [id, []]));
    for (const sr of stepRows) stepsByCheck.get(sr.flow_check_id).push(sr);
  }

  const data = rows.map((r) => ({
    id: r.check_id,
    status: r.status,
    failedStepOrder: r.failed_step_order,
    failureReason: r.failure_reason,
    totalLatencyMs: r.total_latency_ms,
    checkedAt: r.checked_at,
    steps: (stepsByCheck.get(r.id) || []).map((s) => ({
      stepOrder: s.step_order,
      status: s.status,
      httpStatus: s.http_status,
      latencyMs: s.latency_ms,
      errorCode: s.error_code,
      responseSizeBytes: s.response_size_bytes,
      extractedVars: parseJson(s.extracted_vars),
      failedAssertions: parseJson(s.failed_assertions),
      scriptLog: parseJson(s.script_log),
    })),
  }));
  return paginated(data, pagination, total);
}

module.exports = {
  list,
  getById,
  create,
  update,
  setStatus,
  remove,
  runNow,
  listCheckResults,
};
