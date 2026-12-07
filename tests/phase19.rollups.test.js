'use strict';

const { db } = require('../apps/api/src/db');
const { generatePublicId } = require('../apps/api/src/utils/ids');
const {
  computeHour,
  percentile,
} = require('../apps/api/src/modules/maintenance/rollup.service');

async function databaseAvailable() {
  try {
    await db.query('SELECT 1');
    return true;
  } catch (_e) {
    return false;
  }
}

describe('Phase 19 — percentile math', () => {
  test('nearest-rank p50/p95/p99 on a sorted list', () => {
    const sorted = Array.from({ length: 100 }, (_, i) => i + 1); // 1..100
    expect(percentile(sorted, 50)).toBe(50);
    expect(percentile(sorted, 95)).toBe(95);
    expect(percentile(sorted, 99)).toBe(99);
  });
  test('empty array returns null', () => {
    expect(percentile([], 50)).toBeNull();
  });
  test('single-element array returns the only value', () => {
    expect(percentile([42], 95)).toBe(42);
  });
});

describe('Phase 19 — hourly rollup compute', () => {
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

  async function setupMonitor() {
    const [org] = await db.query(
      "INSERT INTO organizations (public_id, name, slug, status) VALUES (?, ?, ?, 'active')",
      [generatePublicId(), 'R Org', `r-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`]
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
    return { orgId: org.insertId, monitorId: mon.insertId };
  }

  test('compute rollup with mixed statuses produces expected counts + percentiles', async () => {
    if (!available) return;
    const { orgId, monitorId } = await setupMonitor();

    // Use a fixed hour in the past so UTC_TIMESTAMP() doesn't advance under us.
    const bucket = new Date(Date.UTC(2026, 10, 15, 12, 0, 0, 0));
    const insertAt = (offsetMinutes, status, latencyMs) =>
      db.query(
        `INSERT INTO monitor_check_results
           (organization_id, monitor_id, check_id, region, status, http_status,
            latency_ms, checked_at)
         VALUES (?, ?, ?, 'default', ?, 200, ?, ?)`,
        [
          orgId,
          monitorId,
          generatePublicId(),
          status,
          latencyMs,
          new Date(bucket.getTime() + offsetMinutes * 60_000)
            .toISOString()
            .slice(0, 23)
            .replace('T', ' '),
        ]
      );

    // 10 successes (latencies 100..1000), 2 failures, 1 timeout.
    for (let i = 0; i < 10; i += 1) await insertAt(i, 'success', (i + 1) * 100);
    await insertAt(10, 'failure', null);
    await insertAt(11, 'failure', null);
    await insertAt(12, 'timeout', null);

    const res = await computeHour(bucket);
    expect(res.buckets).toBe(1);

    const [rollup] = await db.query(
      'SELECT * FROM monitor_hourly_rollup WHERE monitor_id = ? AND region = ?',
      [monitorId, 'default']
    );
    expect(rollup).toHaveLength(1);
    expect(rollup[0].count_success).toBe(10);
    expect(rollup[0].count_failure).toBe(2);
    expect(rollup[0].count_timeout).toBe(1);
    expect(rollup[0].latency_p50_ms).toBe(500);
    expect(rollup[0].latency_p95_ms).toBe(1000);
    expect(rollup[0].latency_p99_ms).toBe(1000);
    expect(rollup[0].latency_max_ms).toBe(1000);
  });

  test('recomputing the same hour is idempotent (upsert)', async () => {
    if (!available) return;
    const { orgId, monitorId } = await setupMonitor();
    const bucket = new Date(Date.UTC(2026, 10, 16, 8, 0, 0, 0));
    await db.query(
      `INSERT INTO monitor_check_results
         (organization_id, monitor_id, check_id, region, status, http_status, latency_ms, checked_at)
       VALUES (?, ?, ?, 'default', 'success', 200, 100, ?)`,
      [
        orgId,
        monitorId,
        generatePublicId(),
        new Date(bucket.getTime() + 60_000).toISOString().slice(0, 23).replace('T', ' '),
      ]
    );
    await computeHour(bucket);
    await computeHour(bucket);
    const [rows] = await db.query(
      'SELECT COUNT(*) AS c FROM monitor_hourly_rollup WHERE monitor_id = ? AND hour_bucket = ?',
      [monitorId, bucket.toISOString().slice(0, 23).replace('T', ' ')]
    );
    expect(rows[0].c).toBe(1);
  });

  test('rollup splits by region', async () => {
    if (!available) return;
    const { orgId, monitorId } = await setupMonitor();
    const bucket = new Date(Date.UTC(2026, 10, 17, 10, 0, 0, 0));
    for (const region of ['us', 'eu']) {
      await db.query(
        `INSERT INTO monitor_check_results
           (organization_id, monitor_id, check_id, region, status, http_status, latency_ms, checked_at)
         VALUES (?, ?, ?, ?, 'success', 200, 200, ?)`,
        [
          orgId,
          monitorId,
          generatePublicId(),
          region,
          new Date(bucket.getTime() + 30_000).toISOString().slice(0, 23).replace('T', ' '),
        ]
      );
    }
    await computeHour(bucket);
    const [rows] = await db.query(
      'SELECT region FROM monitor_hourly_rollup WHERE monitor_id = ? ORDER BY region',
      [monitorId]
    );
    expect(rows.map((r) => r.region)).toEqual(['eu', 'us']);
  });
});
