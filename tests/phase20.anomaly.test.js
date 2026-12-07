'use strict';

const { db } = require('../apps/api/src/db');
const { generatePublicId } = require('../apps/api/src/utils/ids');
const {
  evaluateMonitor,
  median,
  medianAbsoluteDeviation,
  MIN_BASELINE_SAMPLES,
} = require('../apps/api/src/modules/intelligence/anomaly.service');

async function databaseAvailable() {
  try {
    await db.query('SELECT 1');
    return true;
  } catch (_e) {
    return false;
  }
}

describe('Phase 20 — statistics helpers', () => {
  test('median of even-length list averages the middle two', () => {
    expect(median([1, 2, 3, 4])).toBe(2.5);
  });
  test('median of odd-length list is the middle', () => {
    expect(median([5, 1, 9, 3, 7])).toBe(5);
  });
  test('MAD is 0 when all values equal the median', () => {
    expect(medianAbsoluteDeviation([5, 5, 5, 5], 5)).toBe(0);
  });
  test('MAD measures spread', () => {
    const vals = [1, 2, 3, 4, 5];
    const m = median(vals);
    expect(medianAbsoluteDeviation(vals, m)).toBeGreaterThan(0);
  });
});

describe('Phase 20 — anomaly detection', () => {
  let available = false;
  const createdOrgIds = [];

  beforeAll(async () => {
    available = await databaseAvailable();
  });

  afterAll(async () => {
    if (!available) return;
    for (const orgId of createdOrgIds) {
      await db.query('DELETE FROM organizations WHERE id = ?', [orgId]);
    }
  });

  async function setupMonitorWithHistory({ baselineP95, currentP95 }) {
    const [org] = await db.query(
      "INSERT INTO organizations (public_id, name, slug, status) VALUES (?, ?, ?, 'active')",
      [generatePublicId(), 'An Org', `an-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`]
    );
    createdOrgIds.push(org.insertId);
    const [proj] = await db.query(
      "INSERT INTO projects (public_id, organization_id, name, environment, status) VALUES (?, ?, 'P', 'p', 'active')",
      [generatePublicId(), org.insertId]
    );
    const [mon] = await db.query(
      `INSERT INTO monitors
         (public_id, organization_id, project_id, name, target_url, method,
          interval_seconds, timeout_ms, expected_status_min, expected_status_max,
          status, anomaly_detection_enabled)
       VALUES (?, ?, ?, 'M', 'https://example.com', 'GET', 60, 5000, 200, 299, 'active', TRUE)`,
      [generatePublicId(), org.insertId, proj.insertId]
    );

    // Seed MIN_BASELINE_SAMPLES hours of history plus one current-hour
    // rollup. The "current hour" from the service's POV is the previous
    // fully-closed hour. We insert rollup rows anchored at that hour and
    // the 36 hours before it so the baseline window has enough samples.
    const now = new Date();
    const currentHourStart = new Date(Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      now.getUTCHours() - 1,
      0, 0, 0
    ));
    for (let i = 1; i <= MIN_BASELINE_SAMPLES + 6; i += 1) {
      const bucket = new Date(currentHourStart.getTime() - i * 3600_000);
      await db.query(
        `INSERT INTO monitor_hourly_rollup
           (monitor_id, region, hour_bucket, count_success, count_failure,
            count_timeout, count_blocked, latency_p50_ms, latency_p95_ms, latency_p99_ms, latency_max_ms)
         VALUES (?, 'default', ?, 60, 0, 0, 0, ?, ?, ?, ?)`,
        [
          mon.insertId,
          bucket.toISOString().slice(0, 23).replace('T', ' '),
          baselineP95 / 2,
          baselineP95,
          baselineP95,
          baselineP95,
        ]
      );
    }
    // Current hour row.
    await db.query(
      `INSERT INTO monitor_hourly_rollup
         (monitor_id, region, hour_bucket, count_success, count_failure,
          count_timeout, count_blocked, latency_p50_ms, latency_p95_ms, latency_p99_ms, latency_max_ms)
       VALUES (?, 'default', ?, 60, 0, 0, 0, ?, ?, ?, ?)`,
      [
        mon.insertId,
        currentHourStart.toISOString().slice(0, 23).replace('T', ' '),
        currentP95 / 2,
        currentP95,
        currentP95,
        currentP95,
      ]
    );

    return { orgId: org.insertId, monitorId: mon.insertId };
  }

  test('current hour within baseline does NOT open an incident', async () => {
    if (!available) return;
    const ctx = await setupMonitorWithHistory({ baselineP95: 100, currentP95: 110 });
    const [monitor] = await db.query(
      'SELECT id, organization_id, project_id, name FROM monitors WHERE id = ?',
      [ctx.monitorId]
    );
    const res = await evaluateMonitor(monitor[0]);
    expect(res.opened).toBe(false);
  });

  test('current hour >> baseline opens an anomaly incident', async () => {
    if (!available) return;
    // Baseline p95 = 100 with no variance → MAD = 0. Threshold = 100 + 3*0 = 100.
    // Current p95 = 500 → opens.
    const ctx = await setupMonitorWithHistory({ baselineP95: 100, currentP95: 500 });
    const [monitor] = await db.query(
      'SELECT id, organization_id, project_id, name FROM monitors WHERE id = ?',
      [ctx.monitorId]
    );
    const res = await evaluateMonitor(monitor[0]);
    expect(res.opened).toBe(true);

    const [inc] = await db.query(
      `SELECT title, severity, cause FROM incidents
       WHERE monitor_id = ? AND cause = 'anomaly'`,
      [ctx.monitorId]
    );
    expect(inc).toHaveLength(1);
    expect(inc[0].severity).toBe('medium');
    expect(inc[0].title).toMatch(/latency anomaly/);
  });

  test('a second run in the same hour does not duplicate the incident', async () => {
    if (!available) return;
    const ctx = await setupMonitorWithHistory({ baselineP95: 100, currentP95: 500 });
    const [monitor] = await db.query(
      'SELECT id, organization_id, project_id, name FROM monitors WHERE id = ?',
      [ctx.monitorId]
    );
    await evaluateMonitor(monitor[0]);
    const res2 = await evaluateMonitor(monitor[0]);
    expect(res2.opened).toBe(false);
    expect(res2.reason).toBe('already_recorded');

    const [inc] = await db.query(
      `SELECT COUNT(*) AS c FROM incidents WHERE monitor_id = ? AND cause = 'anomaly'`,
      [ctx.monitorId]
    );
    expect(inc[0].c).toBe(1);
  });

  test('insufficient history skips the monitor cleanly', async () => {
    if (!available) return;
    const [org] = await db.query(
      "INSERT INTO organizations (public_id, name, slug, status) VALUES (?, ?, ?, 'active')",
      [generatePublicId(), 'Thin Org', `thin-${Date.now()}`]
    );
    createdOrgIds.push(org.insertId);
    const [proj] = await db.query(
      "INSERT INTO projects (public_id, organization_id, name, environment, status) VALUES (?, ?, 'P', 'p', 'active')",
      [generatePublicId(), org.insertId]
    );
    const [mon] = await db.query(
      `INSERT INTO monitors
         (public_id, organization_id, project_id, name, target_url, method,
          interval_seconds, timeout_ms, expected_status_min, expected_status_max, status)
       VALUES (?, ?, ?, 'M', 'https://example.com', 'GET', 60, 5000, 200, 299, 'active')`,
      [generatePublicId(), org.insertId, proj.insertId]
    );
    const res = await evaluateMonitor({ id: mon.insertId, organization_id: org.insertId, project_id: proj.insertId, name: 'M' });
    expect(res.opened).toBe(false);
    expect(res.reason).toBe('insufficient_history');
  });
});
