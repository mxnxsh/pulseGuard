'use strict';

const request = require('supertest');
const { createApp } = require('../apps/api/src/app');
const { db } = require('../apps/api/src/db');
const { generatePublicId } = require('../apps/api/src/utils/ids');

async function databaseAvailable() {
  try {
    await db.query('SELECT 1');
    return true;
  } catch (_e) {
    return false;
  }
}

const app = createApp();
const uniqueEmail = () => `pm_${Date.now()}_${Math.floor(Math.random() * 1e6)}@pulseguard.test`;
const PASSWORD = 'Password123';

async function registerOwner(created) {
  const email = uniqueEmail();
  created.push(email);
  const reg = await request(app)
    .post('/api/v1/auth/register')
    .send({ email, password: PASSWORD, fullName: 'PM Owner' });
  const token = reg.body.accessToken;
  const orgs = await request(app)
    .get('/api/v1/organizations')
    .set('Authorization', `Bearer ${token}`);
  const orgPublicId = orgs.body.data[0].id;
  const [orgRow] = await db.query('SELECT id FROM organizations WHERE public_id = ?', [orgPublicId]);
  return { email, token, orgPublicId, orgInternalId: orgRow[0].id };
}

async function seedResolvedIncident(orgId) {
  const [proj] = await db.query(
    "INSERT INTO projects (public_id, organization_id, name, environment, status) VALUES (?, ?, 'PM Proj', 'p', 'active')",
    [generatePublicId(), orgId]
  );
  const [mon] = await db.query(
    `INSERT INTO monitors
       (public_id, organization_id, project_id, name, target_url, method,
        interval_seconds, timeout_ms, expected_status_min, expected_status_max, status)
     VALUES (?, ?, ?, 'Payments', 'https://example.com', 'GET', 60, 5000, 200, 299, 'active')`,
    [generatePublicId(), orgId, proj.insertId]
  );
  const incidentPublicId = generatePublicId();
  const [inc] = await db.query(
    `INSERT INTO incidents
       (public_id, organization_id, project_id, monitor_id, dedupe_key, title,
        severity, status, started_at, last_triggered_at, resolved_at, occurrence_count)
     VALUES (?, ?, ?, ?, ?, 'Payments is failing', 'high', 'resolved',
             DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 1 HOUR),
             DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 20 MINUTE),
             DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 15 MINUTE), 7)`,
    [incidentPublicId, orgId, proj.insertId, mon.insertId, `monitor:${mon.insertId}:down:r${Date.now()}`]
  );
  // Timeline event.
  await db.query(
    `INSERT INTO incident_events (incident_id, organization_id, event_type, to_status, message)
     VALUES (?, ?, 'incident_opened', 'open', 'Opened after 3 consecutive failures')`,
    [inc.insertId, orgId]
  );
  await db.query(
    `INSERT INTO incident_events (incident_id, organization_id, event_type, from_status, to_status, message)
     VALUES (?, ?, 'incident_resolved', 'open', 'resolved', 'Resolved after 2 consecutive successes')`,
    [inc.insertId, orgId]
  );
  return { incidentPublicId, incidentId: inc.insertId };
}

describe('Phase 20 — postmortem export', () => {
  let available = false;
  const created = [];

  beforeAll(async () => {
    available = await databaseAvailable();
  });

  afterAll(async () => {
    if (!available) return;
    for (const email of created) {
      const [rows] = await db.query('SELECT id FROM users WHERE email = ?', [email]);
      if (rows[0]) {
        const [orgs] = await db.query(
          `SELECT o.id FROM organizations o
           JOIN organization_members m ON m.organization_id = o.id
           WHERE m.user_id = ? AND m.role = 'owner'`,
          [rows[0].id]
        );
        await db.query('DELETE FROM users WHERE id = ?', [rows[0].id]);
        for (const org of orgs) {
          await db.query('DELETE FROM organizations WHERE id = ?', [org.id]);
        }
      }
    }
  });

  test('download markdown for a resolved incident', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    const { incidentPublicId } = await seedResolvedIncident(user.orgInternalId);

    const res = await request(app)
      .get(`/api/v1/organizations/${user.orgPublicId}/incidents/${incidentPublicId}/postmortem.md`)
      .set('Authorization', `Bearer ${user.token}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/markdown');
    expect(res.headers['content-disposition']).toContain(
      `postmortem-${incidentPublicId}.md`
    );
    const body = res.text;
    expect(body).toContain('# Postmortem:');
    expect(body).toContain('Payments is failing');
    expect(body).toContain('## Summary');
    expect(body).toContain('## Timeline');
    expect(body).toContain('incident_opened');
    expect(body).toContain('incident_resolved');
    // Template prompts for human sections are present.
    expect(body).toContain('TODO');
  });

  test('refuses postmortem for an open incident with INCIDENT_NOT_RESOLVED', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    const { incidentPublicId } = await seedResolvedIncident(user.orgInternalId);
    // Flip back to open.
    await db.query(
      `UPDATE incidents SET status = 'open', resolved_at = NULL WHERE public_id = ?`,
      [incidentPublicId]
    );
    const res = await request(app)
      .get(`/api/v1/organizations/${user.orgPublicId}/incidents/${incidentPublicId}/postmortem.md`)
      .set('Authorization', `Bearer ${user.token}`);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INCIDENT_NOT_RESOLVED');
  });

  test('cross-org access is denied (404)', async () => {
    if (!available) return;
    const alice = await registerOwner(created);
    const bob = await registerOwner(created);
    const { incidentPublicId } = await seedResolvedIncident(alice.orgInternalId);

    const res = await request(app)
      .get(`/api/v1/organizations/${bob.orgPublicId}/incidents/${incidentPublicId}/postmortem.md`)
      .set('Authorization', `Bearer ${bob.token}`);
    expect(res.status).toBe(404);
  });
});
