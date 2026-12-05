'use strict';

const request = require('supertest');
const { createApp } = require('../apps/api/src/app');
const { db } = require('../apps/api/src/db');
const { generatePublicId } = require('../apps/api/src/utils/ids');
const { csvEscape } = require('../apps/api/src/modules/exports/exports.service');

async function databaseAvailable() {
  try {
    await db.query('SELECT 1');
    return true;
  } catch (_error) {
    return false;
  }
}

const app = createApp();
const uniqueEmail = () => `exp_${Date.now()}_${Math.floor(Math.random() * 1e6)}@pulseguard.test`;
const PASSWORD = 'Password123';

async function registerOwner(created) {
  const email = uniqueEmail();
  created.push(email);
  const reg = await request(app)
    .post('/api/v1/auth/register')
    .send({ email, password: PASSWORD, fullName: 'Exp User' });
  const token = reg.body.accessToken;
  const orgs = await request(app).get('/api/v1/organizations').set('Authorization', `Bearer ${token}`);
  const orgPublicId = orgs.body.data[0].id;
  const [orgRow] = await db.query('SELECT id FROM organizations WHERE public_id = ?', [orgPublicId]);
  return { email, token, orgPublicId, orgInternalId: orgRow[0].id };
}

async function createProjectAndMonitor(token, orgPublicId) {
  const p = await request(app)
    .post(`/api/v1/organizations/${orgPublicId}/projects`)
    .set('Authorization', `Bearer ${token}`)
    .send({ name: `Exp P ${Date.now()}`, environment: 'prod' });
  const m = await request(app)
    .post(`/api/v1/organizations/${orgPublicId}/projects/${p.body.project.id}/monitors`)
    .set('Authorization', `Bearer ${token}`)
    .send({ name: 'ExpMon', url: 'https://example.com/ok' });
  const [rows] = await db.query('SELECT id FROM monitors WHERE public_id = ?', [m.body.monitor.id]);
  return { projectPublicId: p.body.project.id, monitorPublicId: m.body.monitor.id, monitorInternalId: rows[0].id };
}

describe('Phase 16 — CSV escape', () => {
  test('quotes strings with commas, newlines, or quotes; doubles inner quotes', () => {
    expect(csvEscape('plain')).toBe('plain');
    expect(csvEscape('a,b')).toBe('"a,b"');
    expect(csvEscape('she said "hi"')).toBe('"she said ""hi"""');
    expect(csvEscape('line1\nline2')).toBe('"line1\nline2"');
  });

  test('null/undefined become empty fields', () => {
    expect(csvEscape(null)).toBe('');
    expect(csvEscape(undefined)).toBe('');
  });

  test('numbers are stringified', () => {
    expect(csvEscape(42)).toBe('42');
  });
});

describe('Phase 16 — CSV export endpoints', () => {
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

  test('check-history.csv has the header row and a row per result', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    const { projectPublicId, monitorInternalId } = await createProjectAndMonitor(
      user.token,
      user.orgPublicId
    );

    // Insert 3 results directly.
    for (let i = 0; i < 3; i += 1) {
      await db.query(
        `INSERT INTO monitor_check_results
           (organization_id, monitor_id, check_id, region, status, http_status, latency_ms, checked_at)
         VALUES (?, ?, ?, 'default', 'success', 200, 100, UTC_TIMESTAMP(3))`,
        [user.orgInternalId, monitorInternalId, generatePublicId()]
      );
    }

    const res = await request(app)
      .get(
        `/api/v1/organizations/${user.orgPublicId}/projects/${projectPublicId}/exports/check-history.csv`
      )
      .set('Authorization', `Bearer ${user.token}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['content-disposition']).toContain(`check-history-${projectPublicId}.csv`);

    const lines = res.text.trim().split(/\r?\n/);
    expect(lines[0]).toContain('check_id');
    expect(lines[0]).toContain('monitor_id');
    expect(lines.length).toBe(1 + 3);
  });

  test('incidents.csv returns an empty body for a project with no incidents', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    const { projectPublicId } = await createProjectAndMonitor(user.token, user.orgPublicId);
    const res = await request(app)
      .get(
        `/api/v1/organizations/${user.orgPublicId}/projects/${projectPublicId}/exports/incidents.csv`
      )
      .set('Authorization', `Bearer ${user.token}`);
    expect(res.status).toBe(200);
    const lines = res.text.trim().split(/\r?\n/);
    expect(lines[0]).toContain('incident_id');
    expect(lines.length).toBe(1); // header only
  });

  test('requires authentication', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    const { projectPublicId } = await createProjectAndMonitor(user.token, user.orgPublicId);
    const res = await request(app).get(
      `/api/v1/organizations/${user.orgPublicId}/projects/${projectPublicId}/exports/check-history.csv`
    );
    expect(res.status).toBe(401);
  });
});
