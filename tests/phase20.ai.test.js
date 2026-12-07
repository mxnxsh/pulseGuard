'use strict';

const { db } = require('../apps/api/src/db');
const { generatePublicId } = require('../apps/api/src/utils/ids');
const { stubProvider } = require('../apps/api/src/modules/intelligence/aiProvider');
const { analyzeIncident, getLatestForIncident } = require('../apps/api/src/modules/intelligence/ai.service');

async function databaseAvailable() {
  try {
    await db.query('SELECT 1');
    return true;
  } catch (_e) {
    return false;
  }
}

describe('Phase 20 — heuristic AI provider', () => {
  test('ENOTFOUND dominant error → DNS hypothesis as top result', async () => {
    const checks = [
      { error_code: 'ENOTFOUND', status: 'failure', http_status: null, latency_ms: null, cert_expires_at: null, failed_assertions: null },
      { error_code: 'ENOTFOUND', status: 'failure', http_status: null, latency_ms: null, cert_expires_at: null, failed_assertions: null },
      { error_code: 'ENOTFOUND', status: 'failure', http_status: null, latency_ms: null, cert_expires_at: null, failed_assertions: null },
    ];
    const res = await stubProvider.analyze({ incident: {}, checks, assertions: [] });
    expect(res.hypotheses[0].label).toMatch(/DNS/);
    expect(res.hypotheses[0].likelihood).toBe('high');
    expect(res.confidence).toBeGreaterThan(0.5);
    expect(res.evidenceRefs).toContain('error:ENOTFOUND');
  });

  test('ECONNREFUSED → "upstream process is down" hypothesis', async () => {
    const checks = Array.from({ length: 4 }, () => ({
      error_code: 'ECONNREFUSED', status: 'failure', http_status: null, latency_ms: null,
      cert_expires_at: null, failed_assertions: null,
    }));
    const res = await stubProvider.analyze({ incident: {}, checks, assertions: [] });
    expect(res.hypotheses[0].label).toMatch(/Upstream process is down/);
  });

  test('unexpected status with same http_status → regression hypothesis', async () => {
    const checks = Array.from({ length: 5 }, () => ({
      error_code: 'UNEXPECTED_STATUS', status: 'failure', http_status: 503, latency_ms: 100,
      cert_expires_at: null, failed_assertions: null,
    }));
    const res = await stubProvider.analyze({ incident: {}, checks, assertions: [] });
    expect(res.hypotheses[0].label).toMatch(/HTTP status regression/);
    expect(res.hypotheses[0].reasoning).toContain('503');
  });

  test('assertion failures surface a semantic regression hypothesis', async () => {
    const checks = [
      {
        error_code: 'ASSERTION_FAILED',
        status: 'failure',
        http_status: 200,
        latency_ms: 50,
        cert_expires_at: null,
        failed_assertions: [{ type: 'json_path', reason: '$.status !== "ok"' }],
      },
    ];
    const res = await stubProvider.analyze({ incident: {}, checks, assertions: checks });
    const labels = res.hypotheses.map((h) => h.label);
    expect(labels.some((l) => /assertion/i.test(l))).toBe(true);
  });

  test('empty history yields a low-confidence fallback', async () => {
    const res = await stubProvider.analyze({ incident: {}, checks: [], assertions: [] });
    expect(res.hypotheses[0].likelihood).toBe('low');
    expect(res.confidence).toBeLessThanOrEqual(0.3);
  });

  test('expired cert in captured response → TLS hypothesis', async () => {
    const yesterday = new Date(Date.now() - 24 * 3600_000).toISOString();
    const checks = [
      { error_code: null, status: 'failure', http_status: null, latency_ms: null, cert_expires_at: yesterday, failed_assertions: null },
    ];
    const res = await stubProvider.analyze({ incident: {}, checks, assertions: [] });
    expect(res.hypotheses.some((h) => /certificate/i.test(h.label))).toBe(true);
  });
});

describe('Phase 20 — ai.service persistence', () => {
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

  async function setup() {
    const [org] = await db.query(
      "INSERT INTO organizations (public_id, name, slug, status) VALUES (?, ?, ?, 'active')",
      [generatePublicId(), 'A Org', `a-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`]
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
    const [inc] = await db.query(
      `INSERT INTO incidents
         (public_id, organization_id, project_id, monitor_id, dedupe_key, title,
          severity, status, started_at, last_triggered_at, occurrence_count)
       VALUES (?, ?, ?, ?, ?, 'Down', 'high', 'open', UTC_TIMESTAMP(3), UTC_TIMESTAMP(3), 3)`,
      [generatePublicId(), org.insertId, proj.insertId, mon.insertId, `monitor:${mon.insertId}:down`]
    );
    // Seed a couple failing check results so the analyzer has signal.
    for (let i = 0; i < 3; i += 1) {
      await db.query(
        `INSERT INTO monitor_check_results
           (organization_id, monitor_id, check_id, region, status, http_status, latency_ms, error_code, checked_at)
         VALUES (?, ?, ?, 'default', 'failure', NULL, NULL, 'ENOTFOUND', UTC_TIMESTAMP(3))`,
        [org.insertId, mon.insertId, generatePublicId()]
      );
    }
    return { orgId: org.insertId, monitorId: mon.insertId, incidentId: inc.insertId };
  }

  test('analyzeIncident writes a completed ai_analyses row readable via getLatestForIncident', async () => {
    if (!available) return;
    const ctx = await setup();
    const analysis = await analyzeIncident(ctx.incidentId);
    expect(analysis).toBeTruthy();
    expect(analysis.provider).toBe('stub');

    const latest = await getLatestForIncident(ctx.incidentId);
    expect(latest).toBeTruthy();
    expect(latest.summary).toMatch(/DNS/i);
    expect(latest.hypotheses.length).toBeGreaterThan(0);
    expect(latest.confidence).toBeGreaterThan(0.5);
  });
});
