'use strict';

const { db } = require('../../db');
const { env } = require('../../config/env');
const logger = require('../../utils/logger');

/**
 * Hourly rollups.
 *
 * `computeHour({ hour })` summarises every (monitor_id, region) pair with
 * results in the given UTC hour window. We upsert into monitor_hourly_rollup
 * so re-runs are idempotent. Percentiles use a nearest-rank calculation on
 * the sorted latency array — sufficient at MVP scale; replace with t-digest
 * if a single hour per monitor ever carries 10k+ successful checks.
 *
 * `backfillRecent({ hours })` runs computeHour for the most recent `hours`
 * fully-closed hour windows. Intended for `npm run maintenance:rollup`.
 */

/**
 * Compute and upsert rollups for a single UTC hour. Any monitor/region pair
 * with no raw results in the window is skipped (not inserted).
 *
 * @param {Date} hourStart UTC Date aligned to :00:00.000.
 */
async function computeHour(hourStart) {
  const bucket = toMysqlDatetime(hourStart);
  const nextHour = new Date(hourStart.getTime() + 3600_000);
  const bucketEnd = toMysqlDatetime(nextHour);

  // Pull every result in the window. For typical MVP loads this is small
  // (interval 60s × 60 min = 60 rows per monitor per region per hour).
  const [rows] = await db.query(
    `SELECT monitor_id, region, status, latency_ms
     FROM monitor_check_results
     WHERE checked_at >= ? AND checked_at < ?`,
    [bucket, bucketEnd]
  );
  if (rows.length === 0) return { bucket, buckets: 0 };

  // Group by (monitor_id, region).
  const grouped = new Map();
  for (const r of rows) {
    const key = `${r.monitor_id}|${r.region}`;
    if (!grouped.has(key)) {
      grouped.set(key, {
        monitorId: r.monitor_id,
        region: r.region,
        counts: { success: 0, failure: 0, timeout: 0, blocked: 0 },
        successLatencies: [],
      });
    }
    const g = grouped.get(key);
    if (g.counts[r.status] !== undefined) g.counts[r.status] += 1;
    if (r.status === 'success' && r.latency_ms != null) {
      g.successLatencies.push(r.latency_ms);
    }
  }

  let buckets = 0;
  for (const g of grouped.values()) {
    const sorted = g.successLatencies.slice().sort((a, b) => a - b);
    const p50 = percentile(sorted, 50);
    const p95 = percentile(sorted, 95);
    const p99 = percentile(sorted, 99);
    const max = sorted.length > 0 ? sorted[sorted.length - 1] : null;

    // eslint-disable-next-line no-await-in-loop
    await db.query(
      `INSERT INTO monitor_hourly_rollup
         (monitor_id, region, hour_bucket, count_success, count_failure,
          count_timeout, count_blocked, latency_p50_ms, latency_p95_ms,
          latency_p99_ms, latency_max_ms, computed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(3))
       ON DUPLICATE KEY UPDATE
         count_success = VALUES(count_success),
         count_failure = VALUES(count_failure),
         count_timeout = VALUES(count_timeout),
         count_blocked = VALUES(count_blocked),
         latency_p50_ms = VALUES(latency_p50_ms),
         latency_p95_ms = VALUES(latency_p95_ms),
         latency_p99_ms = VALUES(latency_p99_ms),
         latency_max_ms = VALUES(latency_max_ms),
         computed_at = UTC_TIMESTAMP(3)`,
      [
        g.monitorId,
        g.region,
        bucket,
        g.counts.success,
        g.counts.failure,
        g.counts.timeout,
        g.counts.blocked,
        p50,
        p95,
        p99,
        max,
      ]
    );
    buckets += 1;
  }

  logger.info('Hourly rollup computed', {
    bucket,
    buckets,
    rawResults: rows.length,
  });
  return { bucket, buckets };
}

/**
 * Compute rollups for the last `hours` fully-closed hour windows.
 * The current hour is skipped — it may still be receiving writes.
 */
async function backfillRecent({ hours = env.ROLLUP_MAX_HOURS_PER_RUN } = {}) {
  const now = new Date();
  // Start of the current hour UTC.
  const currentHourStart = new Date(Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
    now.getUTCHours(),
    0, 0, 0
  ));

  let totalBuckets = 0;
  let hoursProcessed = 0;
  for (let i = 1; i <= hours; i += 1) {
    const bucket = new Date(currentHourStart.getTime() - i * 3600_000);
    // eslint-disable-next-line no-await-in-loop
    const res = await computeHour(bucket);
    totalBuckets += res.buckets;
    hoursProcessed += 1;
  }
  logger.info('Rollup backfill complete', { hours: hoursProcessed, totalBuckets });
  return { hours: hoursProcessed, totalBuckets };
}

/**
 * Nearest-rank percentile on a pre-sorted ascending array of numbers.
 * Returns null on empty input.
 */
function percentile(sorted, p) {
  if (!sorted || sorted.length === 0) return null;
  if (sorted.length === 1) return sorted[0];
  const rank = Math.ceil((p / 100) * sorted.length);
  const idx = Math.max(0, Math.min(sorted.length - 1, rank - 1));
  return sorted[idx];
}

function toMysqlDatetime(d) {
  return d.toISOString().slice(0, 23).replace('T', ' ');
}

module.exports = { computeHour, backfillRecent, percentile };
