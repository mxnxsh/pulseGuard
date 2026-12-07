'use strict';

const { db } = require('../../db');
const { paginated } = require('../../utils/pagination');
const { resolveMonitor } = require('../monitors/monitors.service');

/**
 * Supported time windows. Each maps to a MySQL interval clause; keeping this a
 * closed set (rather than free-form) means the value can be safely inlined into
 * SQL without user input and lets the response document the exact semantics.
 */
const WINDOWS = {
  '1h': { intervalSql: 'INTERVAL 1 HOUR', hours: 1, label: '1h' },
  '24h': { intervalSql: 'INTERVAL 24 HOUR', hours: 24, label: '24h' },
  '7d': { intervalSql: 'INTERVAL 7 DAY', hours: 24 * 7, label: '7d' },
  '30d': { intervalSql: 'INTERVAL 30 DAY', hours: 24 * 30, label: '30d' },
};

// Phase 19 — use rollups instead of raw results when the window is long
// enough that scanning every raw row would be wasteful. The 1h window still
// goes to raw so the data is maximally fresh (rollups lag by up to an hour
// until the next `maintenance:rollup` run).
const USE_ROLLUPS_FROM = new Set(['24h', '7d', '30d']);

function shapeResult(row) {
  return {
    id: row.check_id,
    status: row.status,
    httpStatus: row.http_status,
    latencyMs: row.latency_ms,
    errorCode: row.error_code,
    responseHeaders: row.response_headers ?? null,
    responseBodyPreview: row.response_body_preview ?? null,
    responseSizeBytes: row.response_size_bytes ?? null,
    certExpiresAt: row.cert_expires_at ?? null,
    failedAssertions: row.failed_assertions ?? null,
    checkedAt: row.checked_at,
  };
}

/**
 * Paginated list of a monitor's check history. Ownership is enforced by
 * resolving the monitor within (orgId, projectPublicId) first.
 * @param {number} organizationId
 * @param {string} projectPublicId
 * @param {string} monitorPublicId
 * @param {{ page:number, pageSize:number, limit:number, offset:number }} pagination
 * @param {{ status?: string }} filters
 */
async function getHistory(organizationId, projectPublicId, monitorPublicId, pagination, filters = {}) {
  const monitor = await resolveMonitor(organizationId, projectPublicId, monitorPublicId);

  const where = ['monitor_id = ?'];
  const params = [monitor.id];
  if (filters.status) {
    where.push('status = ?');
    params.push(filters.status);
  }
  const whereSql = where.join(' AND ');

  const [countRows] = await db.query(
    `SELECT COUNT(*) AS total FROM monitor_check_results WHERE ${whereSql}`,
    params
  );
  const total = countRows[0].total;

  const [rows] = await db.query(
    `SELECT check_id, status, http_status, latency_ms, error_code,
            response_headers, response_body_preview, response_size_bytes,
            cert_expires_at, failed_assertions, checked_at
     FROM monitor_check_results
     WHERE ${whereSql}
     ORDER BY checked_at DESC, id DESC
     LIMIT ? OFFSET ?`,
    [...params, pagination.limit, pagination.offset]
  );
  return paginated(rows.map(shapeResult), pagination, total);
}

/**
 * Uptime + latency summary over a fixed window.
 *
 * Semantics:
 *   - `window` selects a rolling window ending at now (UTC): the query is
 *     `checked_at >= UTC_TIMESTAMP(3) - INTERVAL X`.
 *   - `totalChecks` counts every persisted result in the window regardless of
 *     status.
 *   - `successCount` counts rows with status='success'.
 *   - `uptimePercent` = successCount / totalChecks * 100, rounded to 2dp.
 *     Reported as `null` when there is no data (never a misleading 0 or 100).
 *   - Latency stats (min/avg/max, ms) are computed over successful checks only,
 *     so a timeout row's null latency does not skew averages. Reported as `null`
 *     when no successful checks fell in the window.
 *   - Counts by status are returned to help clients render breakdowns without
 *     issuing extra queries.
 *
 * P50/P95 latency is intentionally deferred (see docs/FUTURE_SUGGESTIONS.md):
 * MySQL 8 has no built-in percentile aggregate, and app-side percentiles would
 * require loading unbounded rows.
 *
 * @param {number} organizationId
 * @param {string} projectPublicId
 * @param {string} monitorPublicId
 * @param {'1h'|'24h'|'7d'|'30d'} windowKey
 */
async function getSummary(organizationId, projectPublicId, monitorPublicId, windowKey) {
  const monitor = await resolveMonitor(organizationId, projectPublicId, monitorPublicId);
  const window = WINDOWS[windowKey];

  // Phase 19 — windows ≥ 24h read from the hourly rollup table so p50/p95/p99
  // are available without scanning raw results. We fall back to raw results
  // for the 1h window (maximally fresh) and whenever the rollup table is
  // empty for that monitor in the window (e.g. the rollup CLI hasn't run yet).
  if (USE_ROLLUPS_FROM.has(windowKey)) {
    const fromRollups = await summaryFromRollups(monitor, window);
    if (fromRollups) return fromRollups;
  }

  return summaryFromRaw(monitor, window);
}

/**
 * Pulls hourly rollup rows in the window, sums the per-hour counts, and
 * takes a weighted-average p95 / max-of-max for latency. Returns null when
 * no rollup rows exist (caller then falls back to raw).
 */
async function summaryFromRollups(monitor, window) {
  const [rows] = await db.query(
    `SELECT region,
            count_success, count_failure, count_timeout, count_blocked,
            latency_p50_ms, latency_p95_ms, latency_p99_ms, latency_max_ms
     FROM monitor_hourly_rollup
     WHERE monitor_id = ?
       AND hour_bucket >= DATE_SUB(UTC_TIMESTAMP(3), ${window.intervalSql})`,
    [monitor.id]
  );
  if (rows.length === 0) return null;

  let success = 0;
  let failure = 0;
  let timeoutCount = 0;
  let blocked = 0;
  // Approximate percentiles by taking the MAX of per-hour percentiles: this
  // is a conservative (pessimistic) estimate — the real p95 across all hours
  // cannot exceed the highest hourly p95 observed. Good enough for an SLO
  // dashboard; exact cross-hour percentiles would require a t-digest.
  let p50 = null;
  let p95 = null;
  let p99 = null;
  let maxLat = null;
  for (const r of rows) {
    success += Number(r.count_success) || 0;
    failure += Number(r.count_failure) || 0;
    timeoutCount += Number(r.count_timeout) || 0;
    blocked += Number(r.count_blocked) || 0;
    if (r.latency_p50_ms != null) p50 = Math.max(p50 ?? 0, r.latency_p50_ms);
    if (r.latency_p95_ms != null) p95 = Math.max(p95 ?? 0, r.latency_p95_ms);
    if (r.latency_p99_ms != null) p99 = Math.max(p99 ?? 0, r.latency_p99_ms);
    if (r.latency_max_ms != null) maxLat = Math.max(maxLat ?? 0, r.latency_max_ms);
  }
  const total = success + failure + timeoutCount + blocked;
  const uptimePercent = total === 0 ? null : Math.round((success / total) * 10_000) / 100;

  return {
    monitorId: monitor.public_id,
    window: window.label,
    source: 'rollup',
    totalChecks: total,
    counts: { success, failure, timeout: timeoutCount, blocked },
    uptimePercent,
    latencyMs: success === 0
      ? { min: null, avg: null, max: null, p50: null, p95: null, p99: null }
      : { min: null, avg: null, max: maxLat, p50, p95, p99 },
  };
}

async function summaryFromRaw(monitor, window) {
  const intervalSql = window.intervalSql;
  const [aggRows] = await db.query(
    `SELECT
       COUNT(*) AS total_checks,
       SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS success_count,
       SUM(CASE WHEN status = 'failure' THEN 1 ELSE 0 END) AS failure_count,
       SUM(CASE WHEN status = 'timeout' THEN 1 ELSE 0 END) AS timeout_count,
       SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END) AS blocked_count,
       MIN(CASE WHEN status = 'success' THEN latency_ms END) AS min_latency,
       AVG(CASE WHEN status = 'success' THEN latency_ms END) AS avg_latency,
       MAX(CASE WHEN status = 'success' THEN latency_ms END) AS max_latency
     FROM monitor_check_results
     WHERE monitor_id = ?
       AND checked_at >= UTC_TIMESTAMP(3) - ${intervalSql}`,
    [monitor.id]
  );
  const agg = aggRows[0];
  const total = Number(agg.total_checks) || 0;
  const success = Number(agg.success_count) || 0;
  const failure = Number(agg.failure_count) || 0;
  const timeoutCount = Number(agg.timeout_count) || 0;
  const blocked = Number(agg.blocked_count) || 0;
  const uptimePercent = total === 0 ? null : Math.round((success / total) * 10_000) / 100;

  return {
    monitorId: monitor.public_id,
    window: window.label,
    source: 'raw',
    totalChecks: total,
    counts: { success, failure, timeout: timeoutCount, blocked },
    uptimePercent,
    latencyMs:
      success === 0
        ? { min: null, avg: null, max: null }
        : {
            min: agg.min_latency === null ? null : Number(agg.min_latency),
            avg: agg.avg_latency === null ? null : Math.round(Number(agg.avg_latency)),
            max: agg.max_latency === null ? null : Number(agg.max_latency),
          },
  };
}

module.exports = { getHistory, getSummary, WINDOWS };
