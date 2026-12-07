'use strict';

const { withTransaction } = require('../../db');
const { env } = require('../../config/env');
const logger = require('../../utils/logger');
const { enqueueCheck, getQueueDepth } = require('../../queues/checkQueue');

/**
 * Atomically claims up to `limit` monitors that are due (active + next_run_at
 * is in the past). For each claimed monitor, next_run_at is advanced by
 * interval_seconds, then a check job is enqueued.
 *
 * Uses SELECT ... FOR UPDATE SKIP LOCKED so multiple scheduler instances can
 * safely run in parallel: each row is claimed by exactly one scheduler per
 * tick. If SKIP LOCKED is unsupported by the MySQL version, the transaction
 * still serializes correctly (locks would wait rather than skip).
 *
 * Returns the list of claimed monitor ids for observability.
 * @param {number} limit
 * @returns {Promise<{ claimed: number, checkIds: string[] }>}
 */
async function claimAndEnqueueDue(limit = env.SCHEDULER_BATCH_SIZE) {
  // Phase 19 — backpressure: when queue depth is above the configured
  // threshold, halve the claim limit so we stop piling work onto an
  // already-saturated queue. The /health/ready endpoint surfaces the same
  // signal so the UI can show a banner.
  let effectiveLimit = limit;
  try {
    const depth = await getQueueDepth();
    if (depth >= env.QUEUE_BACKPRESSURE_THRESHOLD) {
      effectiveLimit = Math.max(1, Math.floor(limit / 2));
      logger.warn('Scheduler applying backpressure', {
        depth,
        threshold: env.QUEUE_BACKPRESSURE_THRESHOLD,
        originalLimit: limit,
        effectiveLimit,
      });
    }
  } catch (_e) {
    // Non-fatal — proceed with the configured limit if the depth probe fails.
  }

  // Monitors.
  const claimedMonitors = await withTransaction(async (conn) => {
    const [rows] = await conn.query(
      `SELECT id, organization_id, interval_seconds, regions
       FROM monitors
       WHERE status = 'active' AND next_run_at IS NOT NULL AND next_run_at <= UTC_TIMESTAMP(3)
       ORDER BY next_run_at
       LIMIT ?
       FOR UPDATE SKIP LOCKED`,
      [effectiveLimit]
    );
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const cases = rows
      .map((r) => `WHEN ${r.id} THEN DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ${r.interval_seconds} SECOND)`)
      .join(' ');
    const placeholders = ids.map(() => '?').join(',');
    await conn.query(
      `UPDATE monitors SET next_run_at = CASE id ${cases} END WHERE id IN (${placeholders})`,
      ids
    );
    return rows;
  });

  // Phase 17 — flows share the same scheduling state machine.
  const claimedFlows = await withTransaction(async (conn) => {
    const [rows] = await conn.query(
      `SELECT id, organization_id, interval_seconds
       FROM flows
       WHERE status = 'active' AND next_run_at IS NOT NULL AND next_run_at <= UTC_TIMESTAMP(3)
       ORDER BY next_run_at
       LIMIT ?
       FOR UPDATE SKIP LOCKED`,
      [effectiveLimit]
    );
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const cases = rows
      .map((r) => `WHEN ${r.id} THEN DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ${r.interval_seconds} SECOND)`)
      .join(' ');
    const placeholders = ids.map(() => '?').join(',');
    await conn.query(
      `UPDATE flows SET next_run_at = CASE id ${cases} END WHERE id IN (${placeholders})`,
      ids
    );
    return rows;
  });

  const checkIds = [];
  for (const monitor of claimedMonitors) {
    // Phase 19 — if the monitor opts into multi-region, fan out one job per
    // region. Each region's worker filters jobs by WORKER_REGION. A single
    // undifferentiated job (no region on payload) runs on any worker.
    const regions = parseRegionsField(monitor.regions);
    if (regions && regions.length > 0) {
      for (const region of regions) {
        // eslint-disable-next-line no-await-in-loop
        const { checkId, enqueued } = await enqueueCheck({
          monitorId: monitor.id,
          organizationId: monitor.organization_id,
          region,
        });
        if (enqueued) checkIds.push(checkId);
      }
    } else {
      // Single-region monitor: no region tag; the worker writes its own.
      // eslint-disable-next-line no-await-in-loop
      const { checkId, enqueued } = await enqueueCheck({
        monitorId: monitor.id,
        organizationId: monitor.organization_id,
      });
      if (enqueued) checkIds.push(checkId);
    }
  }
  for (const flow of claimedFlows) {
    const { checkId, enqueued } = await enqueueCheck({
      kind: 'flow',
      flowId: flow.id,
      organizationId: flow.organization_id,
    });
    if (enqueued) checkIds.push(checkId);
  }

  const totalClaimed = claimedMonitors.length + claimedFlows.length;
  if (totalClaimed > 0) {
    logger.info('Scheduler tick', {
      monitors: claimedMonitors.length,
      flows: claimedFlows.length,
      enqueued: checkIds.length,
    });
  }
  return { claimed: totalClaimed, checkIds };
}

function parseRegionsField(v) {
  if (v == null) return null;
  if (Array.isArray(v)) return v;
  if (typeof v === 'object') return v;
  try {
    const parsed = JSON.parse(v);
    return Array.isArray(parsed) ? parsed : null;
  } catch (_e) {
    return null;
  }
}

module.exports = { claimAndEnqueueDue };
