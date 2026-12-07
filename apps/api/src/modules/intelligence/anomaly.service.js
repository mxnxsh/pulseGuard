'use strict';

const { db } = require('../../db');
const { env } = require('../../config/env');
const ApiError = require('../../utils/ApiError');
const logger = require('../../utils/logger');
const { generatePublicId } = require('../../utils/ids');

/**
 * Anomaly detection — soft alerts when latency departs from baseline.
 *
 * Model:
 *   - Baseline for a monitor = latency_p95 from monitor_hourly_rollup over the
 *     last BASELINE_DAYS days. We use p95 (not median) because the goal is
 *     to catch tail-latency regressions that median smooths over.
 *   - Spread = median absolute deviation (MAD) of those p95s. MAD is more
 *     robust than stddev when the history itself has occasional spikes
 *     (which it will — that's the whole reason the monitor exists).
 *   - "Anomaly" when current_hour.p95 > baseline_median + k * MAD
 *     where k = 3 by default. k is tunable via ANOMALY_THRESHOLD_K.
 *
 * On detection we open a severity-'medium' incident with a distinct
 * dedupe_key `monitor:{id}:anomaly:{YYYY-MM-DDTHH}` so there is at most one
 * anomaly incident per monitor per hour. These incidents are visible in the
 * normal incident list but marked (via `cause`) as anomaly-sourced, so an
 * on-call rotation can filter them out if needed.
 *
 * We intentionally do NOT send notifications for anomaly incidents in this
 * phase — the signal is noisier than threshold-based alerts and needs a
 * dedicated channel preference to opt in. Wired as a future enhancement.
 */

const BASELINE_DAYS = 7;
const MIN_BASELINE_SAMPLES = 24; // at least a day of hourly data to be meaningful

async function scan() {
  const [monitors] = await db.query(
    `SELECT id, organization_id, project_id, name
     FROM monitors
     WHERE status = 'active' AND anomaly_detection_enabled = TRUE`
  );
  let opened = 0;
  let skipped = 0;
  for (const m of monitors) {
    // eslint-disable-next-line no-await-in-loop
    const result = await evaluateMonitor(m);
    if (result?.opened) opened += 1;
    else skipped += 1;
  }
  logger.info('Anomaly scan complete', { monitors: monitors.length, opened, skipped });
  return { monitors: monitors.length, opened, skipped };
}

/**
 * Evaluates a single monitor. Returns `{ opened: true, incidentId }` when
 * an anomaly incident was created this run, otherwise `{ opened: false }`.
 */
async function evaluateMonitor(monitor) {
  // Current hour: the previous fully-closed hour (not "right now") so we
  // compare against a rollup that is actually finalised.
  const now = new Date();
  const currentHourStart = new Date(Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
    now.getUTCHours() - 1,
    0, 0, 0
  ));
  const baselineEnd = currentHourStart;
  const baselineStart = new Date(baselineEnd.getTime() - BASELINE_DAYS * 24 * 3600_000);

  // Load the monitor's historical hourly p95s AND its current-hour p95.
  const [rows] = await db.query(
    `SELECT hour_bucket, latency_p95_ms
     FROM monitor_hourly_rollup
     WHERE monitor_id = ? AND hour_bucket >= ? AND hour_bucket <= ? AND latency_p95_ms IS NOT NULL
     ORDER BY hour_bucket ASC`,
    [monitor.id, mysqlDatetime(baselineStart), mysqlDatetime(currentHourStart)]
  );
  if (rows.length < MIN_BASELINE_SAMPLES) return { opened: false, reason: 'insufficient_history' };

  const currentHourMs = currentHourStart.getTime();
  let currentP95 = null;
  const history = [];
  for (const r of rows) {
    const ms = new Date(r.hour_bucket).getTime();
    if (ms === currentHourMs) currentP95 = r.latency_p95_ms;
    else history.push(r.latency_p95_ms);
  }
  if (currentP95 == null || history.length < MIN_BASELINE_SAMPLES) {
    return { opened: false, reason: 'no_current_hour_data' };
  }

  const baselineMedian = median(history);
  const mad = medianAbsoluteDeviation(history, baselineMedian);
  // 1.4826 converts MAD to an approximate stddev under a normal distribution;
  // standard scaling used everywhere MAD is used as a robust stddev substitute.
  // The MAD-based threshold on its own is too aggressive for very stable
  // baselines (zero variance → threshold = median → any uptick fires), so we
  // also require current_p95 to be at least 50% above the baseline median.
  // Both tests must pass: beats the robust-stddev threshold AND beats a
  // relative floor. The max of the two is what the alert actually needs to
  // exceed.
  const madThreshold = baselineMedian + env.ANOMALY_THRESHOLD_K * mad * 1.4826;
  const relativeFloor = baselineMedian * 1.5;
  const threshold = Math.max(madThreshold, relativeFloor);

  if (currentP95 <= threshold) return { opened: false, reason: 'within_baseline' };

  // Found anomaly. Try to open an incident, dedupe'd to one per monitor per hour.
  const hourTag = hourLabel(currentHourStart);
  const dedupeKey = `monitor:${monitor.id}:anomaly:${hourTag}`;
  const [existing] = await db.query(
    `SELECT id FROM incidents
     WHERE organization_id = ? AND dedupe_key = ? LIMIT 1`,
    [monitor.organization_id, dedupeKey]
  );
  if (existing.length > 0) return { opened: false, reason: 'already_recorded' };

  const title = `${monitor.name} latency anomaly: p95 ${Math.round(currentP95)}ms vs baseline ${Math.round(baselineMedian)}ms`;
  const [insert] = await db.query(
    `INSERT INTO incidents
       (public_id, organization_id, project_id, monitor_id, dedupe_key, title,
        severity, status, cause, started_at, last_triggered_at, occurrence_count)
     VALUES (?, ?, ?, ?, ?, ?, 'medium', 'open', 'anomaly',
             UTC_TIMESTAMP(3), UTC_TIMESTAMP(3), 1)`,
    [
      generatePublicId(),
      monitor.organization_id,
      monitor.project_id,
      monitor.id,
      dedupeKey,
      title,
    ]
  );
  logger.info('Anomaly incident opened', {
    monitorId: monitor.id,
    currentP95,
    baselineMedian,
    threshold: Math.round(threshold),
    incidentId: insert.insertId,
  });
  return { opened: true, incidentId: insert.insertId };
}

// -----------------------------------------------------------------------------
// Statistics
// -----------------------------------------------------------------------------

function median(values) {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function medianAbsoluteDeviation(values, med) {
  if (values.length === 0) return 0;
  const devs = values.map((v) => Math.abs(v - med));
  return median(devs);
}

function mysqlDatetime(d) {
  return d.toISOString().slice(0, 23).replace('T', ' ');
}

function hourLabel(d) {
  return d.toISOString().slice(0, 13); // YYYY-MM-DDTHH
}

/**
 * Validation + update endpoint helper: toggle anomaly detection on a monitor.
 * Used by the monitors update endpoint. Kept here so the whole anomaly story
 * lives in one module.
 */
async function setEnabled(monitorInternalId, enabled) {
  const [result] = await db.query(
    'UPDATE monitors SET anomaly_detection_enabled = ? WHERE id = ?',
    [enabled ? 1 : 0, monitorInternalId]
  );
  if (result.affectedRows === 0) throw ApiError.notFound('Monitor not found');
}

module.exports = {
  scan,
  evaluateMonitor,
  setEnabled,
  median,
  medianAbsoluteDeviation,
  BASELINE_DAYS,
  MIN_BASELINE_SAMPLES,
};
