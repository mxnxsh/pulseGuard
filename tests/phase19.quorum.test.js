'use strict';

const { db } = require('../apps/api/src/db');
const { generatePublicId } = require('../apps/api/src/utils/ids');
const { evaluateAfterCheck } = require('../apps/api/src/modules/incidents/incidents.service');

async function databaseAvailable() {
  try {
    await db.query('SELECT 1');
    return true;
  } catch (_e) {
    return false;
  }
}

describe('Phase 19 — quorum-based incident evaluation', () => {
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

  async function setup(regions) {
    const [org] = await db.query(
      "INSERT INTO organizations (public_id, name, slug, status) VALUES (?, ?, ?, 'active')",
      [generatePublicId(), 'Q Org', `q-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`]
    );
    createdOrgIds.push(org.insertId);
    const [proj] = await db.query(
      "INSERT INTO projects (public_id, organization_id, name, environment, status) VALUES (?, ?, 'QP', 'p', 'active')",
      [generatePublicId(), org.insertId]
    );
    const [mon] = await db.query(
      `INSERT INTO monitors
         (public_id, organization_id, project_id, name, target_url, method,
          interval_seconds, timeout_ms, expected_status_min, expected_status_max,
          regions, status)
       VALUES (?, ?, ?, 'MR', 'https://example.com', 'GET', 60, 5000, 200, 299, ?, 'active')`,
      [
        generatePublicId(),
        org.insertId,
        proj.insertId,
        regions ? JSON.stringify(regions) : null,
      ]
    );
    return { orgId: org.insertId, monitorId: mon.insertId };
  }

  async function insertResult(orgId, monitorId, region, status) {
    await db.query(
      `INSERT INTO monitor_check_results
         (organization_id, monitor_id, check_id, region, status, http_status, latency_ms, checked_at)
       VALUES (?, ?, ?, ?, ?, 200, 100, UTC_TIMESTAMP(3))`,
      [orgId, monitorId, generatePublicId(), region, status]
    );
  }

  test('3 regions: 1 region failing does NOT open an incident (no quorum)', async () => {
    if (!available) return;
    const { orgId, monitorId } = await setup(['us', 'eu', 'ap']);

    for (let i = 0; i < 3; i += 1) await insertResult(orgId, monitorId, 'us', 'failure');
    for (let i = 0; i < 3; i += 1) await insertResult(orgId, monitorId, 'eu', 'success');
    for (let i = 0; i < 3; i += 1) await insertResult(orgId, monitorId, 'ap', 'success');

    const r = await evaluateAfterCheck({ monitorId, organizationId: orgId });
    expect(r.action).toBe('none');

    const [inc] = await db.query('SELECT COUNT(*) AS c FROM incidents WHERE monitor_id = ?', [
      monitorId,
    ]);
    expect(inc[0].c).toBe(0);
  });

  test('3 regions: 2 regions failing DOES open an incident (quorum reached)', async () => {
    if (!available) return;
    const { orgId, monitorId } = await setup(['us', 'eu', 'ap']);

    for (let i = 0; i < 3; i += 1) await insertResult(orgId, monitorId, 'us', 'failure');
    for (let i = 0; i < 3; i += 1) await insertResult(orgId, monitorId, 'eu', 'failure');
    for (let i = 0; i < 3; i += 1) await insertResult(orgId, monitorId, 'ap', 'success');

    const r = await evaluateAfterCheck({ monitorId, organizationId: orgId });
    expect(r.action).toBe('opened');

    const [inc] = await db.query(
      `SELECT title FROM incidents WHERE monitor_id = ? AND status = 'open'`,
      [monitorId]
    );
    expect(inc).toHaveLength(1);
    expect(inc[0].title).toMatch(/2\/3 regions/);
  });

  test('3 regions: all failing → "all regions" wording', async () => {
    if (!available) return;
    const { orgId, monitorId } = await setup(['us', 'eu', 'ap']);

    for (const region of ['us', 'eu', 'ap']) {
      for (let i = 0; i < 3; i += 1) await insertResult(orgId, monitorId, region, 'failure');
    }
    const r = await evaluateAfterCheck({ monitorId, organizationId: orgId });
    expect(r.action).toBe('opened');
    const [inc] = await db.query('SELECT title FROM incidents WHERE monitor_id = ?', [monitorId]);
    expect(inc[0].title).toMatch(/failing in all regions/);
  });

  test('3 regions: open incident resolves when quorum of regions recovers', async () => {
    if (!available) return;
    const { orgId, monitorId } = await setup(['us', 'eu', 'ap']);

    // Open the incident first.
    for (const region of ['us', 'eu']) {
      for (let i = 0; i < 3; i += 1) await insertResult(orgId, monitorId, region, 'failure');
    }
    for (let i = 0; i < 3; i += 1) await insertResult(orgId, monitorId, 'ap', 'success');
    await evaluateAfterCheck({ monitorId, organizationId: orgId });

    // Now recover — us + eu get 2 successes each (the recovery threshold).
    for (const region of ['us', 'eu']) {
      for (let i = 0; i < 2; i += 1) await insertResult(orgId, monitorId, region, 'success');
    }
    const r = await evaluateAfterCheck({ monitorId, organizationId: orgId });
    expect(r.action).toBe('resolved');
    const [open] = await db.query(
      `SELECT COUNT(*) AS c FROM incidents WHERE monitor_id = ? AND status = 'open'`,
      [monitorId]
    );
    expect(open[0].c).toBe(0);
  });

  test('single-region monitor: uses existing per-row threshold (no quorum path)', async () => {
    if (!available) return;
    const { orgId, monitorId } = await setup(null); // regions = NULL

    for (let i = 0; i < 3; i += 1) await insertResult(orgId, monitorId, 'default', 'failure');
    const r = await evaluateAfterCheck({ monitorId, organizationId: orgId });
    expect(r.action).toBe('opened');
    const [inc] = await db.query(
      `SELECT title FROM incidents WHERE monitor_id = ? AND status = 'open'`,
      [monitorId]
    );
    expect(inc[0].title).toMatch(/is failing$/); // no region wording
  });
});
