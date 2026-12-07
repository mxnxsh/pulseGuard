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

describe('Phase 20 — related-incident grouping', () => {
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

  async function setupProject() {
    const [org] = await db.query(
      "INSERT INTO organizations (public_id, name, slug, status) VALUES (?, ?, ?, 'active')",
      [generatePublicId(), 'G Org', `g-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`]
    );
    createdOrgIds.push(org.insertId);
    const [proj] = await db.query(
      "INSERT INTO projects (public_id, organization_id, name, environment, status) VALUES (?, ?, 'G P', 'p', 'active')",
      [generatePublicId(), org.insertId]
    );
    return { orgId: org.insertId, projectId: proj.insertId };
  }

  async function createMonitor(orgId, projectId, name) {
    const [m] = await db.query(
      `INSERT INTO monitors
         (public_id, organization_id, project_id, name, target_url, method,
          interval_seconds, timeout_ms, expected_status_min, expected_status_max, status)
       VALUES (?, ?, ?, ?, 'https://example.com', 'GET', 60, 5000, 200, 299, 'active')`,
      [generatePublicId(), orgId, projectId, name]
    );
    return m.insertId;
  }

  async function failN(orgId, monitorId, n) {
    for (let i = 0; i < n; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await db.query(
        `INSERT INTO monitor_check_results
           (organization_id, monitor_id, check_id, region, status, http_status, latency_ms, checked_at)
         VALUES (?, ?, ?, 'default', 'failure', 500, 100, UTC_TIMESTAMP(3))`,
        [orgId, monitorId, generatePublicId()]
      );
    }
  }

  test('three monitors failing within 2 minutes → one parent + two children (flat tree)', async () => {
    if (!available) return;
    const { orgId, projectId } = await setupProject();
    const m1 = await createMonitor(orgId, projectId, 'A');
    const m2 = await createMonitor(orgId, projectId, 'B');
    const m3 = await createMonitor(orgId, projectId, 'C');

    for (const m of [m1, m2, m3]) {
      await failN(orgId, m, 3);
      // eslint-disable-next-line no-await-in-loop
      await evaluateAfterCheck({ monitorId: m, organizationId: orgId });
    }

    const [rows] = await db.query(
      `SELECT id, title, parent_incident_id FROM incidents
       WHERE organization_id = ? ORDER BY id ASC`,
      [orgId]
    );
    expect(rows).toHaveLength(3);

    // The first incident has no parent (it's the parent of the group).
    const [first, second, third] = rows;
    expect(first.parent_incident_id).toBeNull();
    expect(second.parent_incident_id).toBe(first.id);
    expect(third.parent_incident_id).toBe(first.id);
  });

  test('a monitor failing much later does NOT join the earlier group', async () => {
    if (!available) return;
    const { orgId, projectId } = await setupProject();
    const m1 = await createMonitor(orgId, projectId, 'A');
    const m2 = await createMonitor(orgId, projectId, 'B');

    // Open A.
    await failN(orgId, m1, 3);
    await evaluateAfterCheck({ monitorId: m1, organizationId: orgId });

    // Backdate A's started_at to 10 minutes ago so it's outside the 2-min
    // grouping window when B opens.
    await db.query(
      `UPDATE incidents SET started_at = DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 10 MINUTE)
       WHERE monitor_id = ?`,
      [m1]
    );

    await failN(orgId, m2, 3);
    await evaluateAfterCheck({ monitorId: m2, organizationId: orgId });

    const [rows] = await db.query(
      `SELECT id, parent_incident_id FROM incidents
       WHERE organization_id = ? ORDER BY id ASC`,
      [orgId]
    );
    expect(rows).toHaveLength(2);
    expect(rows[0].parent_incident_id).toBeNull();
    expect(rows[1].parent_incident_id).toBeNull();
  });
});
