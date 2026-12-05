'use strict';

const request = require('supertest');
const { createApp } = require('../apps/api/src/app');
const { db } = require('../apps/api/src/db');

async function databaseAvailable() {
  try {
    await db.query('SELECT 1');
    return true;
  } catch (_error) {
    return false;
  }
}

const app = createApp();
const uniqueEmail = () => `bulk_${Date.now()}_${Math.floor(Math.random() * 1e6)}@pulseguard.test`;
const PASSWORD = 'Password123';

async function registerOwner(created) {
  const email = uniqueEmail();
  created.push(email);
  const reg = await request(app)
    .post('/api/v1/auth/register')
    .send({ email, password: PASSWORD, fullName: 'Bulk User' });
  const token = reg.body.accessToken;
  const orgs = await request(app).get('/api/v1/organizations').set('Authorization', `Bearer ${token}`);
  return { email, token, orgPublicId: orgs.body.data[0].id };
}

async function createProject(token, orgPublicId) {
  const r = await request(app)
    .post(`/api/v1/organizations/${orgPublicId}/projects`)
    .set('Authorization', `Bearer ${token}`)
    .send({ name: `Bulk Project ${Date.now()}`, environment: 'prod' });
  return r.body.project;
}

async function createMonitor(token, orgPublicId, projectPublicId, name) {
  const r = await request(app)
    .post(`/api/v1/organizations/${orgPublicId}/projects/${projectPublicId}/monitors`)
    .set('Authorization', `Bearer ${token}`)
    .send({ name, url: 'https://example.com/health' });
  return r.body.monitor;
}

describe('Phase 16 — monitor bulk operations', () => {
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

  test('bulk pause marks all selected monitors paused and clears next_run_at', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    const project = await createProject(user.token, user.orgPublicId);
    const m1 = await createMonitor(user.token, user.orgPublicId, project.id, 'A');
    const m2 = await createMonitor(user.token, user.orgPublicId, project.id, 'B');

    const res = await request(app)
      .post(
        `/api/v1/organizations/${user.orgPublicId}/projects/${project.id}/monitors/bulk`
      )
      .set('Authorization', `Bearer ${user.token}`)
      .send({ action: 'pause', monitorIds: [m1.id, m2.id] });

    expect(res.status).toBe(200);
    expect(res.body.action).toBe('pause');
    expect(res.body.succeeded).toHaveLength(2);
    expect(res.body.failed).toHaveLength(0);

    const [rows] = await db.query(
      'SELECT status, next_run_at FROM monitors WHERE public_id IN (?, ?)',
      [m1.id, m2.id]
    );
    for (const r of rows) {
      expect(r.status).toBe('paused');
      expect(r.next_run_at).toBeNull();
    }
  });

  test('bulk resume re-arms next_run_at', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    const project = await createProject(user.token, user.orgPublicId);
    const m = await createMonitor(user.token, user.orgPublicId, project.id, 'R');
    await db.query(
      "UPDATE monitors SET status='paused', next_run_at=NULL WHERE public_id = ?",
      [m.id]
    );
    const res = await request(app)
      .post(
        `/api/v1/organizations/${user.orgPublicId}/projects/${project.id}/monitors/bulk`
      )
      .set('Authorization', `Bearer ${user.token}`)
      .send({ action: 'resume', monitorIds: [m.id] });
    expect(res.status).toBe(200);
    const [rows] = await db.query('SELECT status, next_run_at FROM monitors WHERE public_id = ?', [
      m.id,
    ]);
    expect(rows[0].status).toBe('active');
    expect(rows[0].next_run_at).not.toBeNull();
  });

  test('unknown ids report as failed but succeed for known ones', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    const project = await createProject(user.token, user.orgPublicId);
    const m = await createMonitor(user.token, user.orgPublicId, project.id, 'M');
    const res = await request(app)
      .post(
        `/api/v1/organizations/${user.orgPublicId}/projects/${project.id}/monitors/bulk`
      )
      .set('Authorization', `Bearer ${user.token}`)
      .send({ action: 'pause', monitorIds: [m.id, '01HZZZZZZZZZZZZZZZZZZZZZZZ'] });
    expect(res.status).toBe(200);
    expect(res.body.succeeded.map((s) => s.id)).toContain(m.id);
    expect(res.body.failed[0].error).toBe('not_found');
  });

  test('bulk delete removes the selected monitors', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    const project = await createProject(user.token, user.orgPublicId);
    const m1 = await createMonitor(user.token, user.orgPublicId, project.id, 'D1');
    const m2 = await createMonitor(user.token, user.orgPublicId, project.id, 'D2');
    const res = await request(app)
      .post(
        `/api/v1/organizations/${user.orgPublicId}/projects/${project.id}/monitors/bulk`
      )
      .set('Authorization', `Bearer ${user.token}`)
      .send({ action: 'delete', monitorIds: [m1.id, m2.id] });
    expect(res.status).toBe(200);
    expect(res.body.succeeded).toHaveLength(2);
    const [rows] = await db.query('SELECT COUNT(*) AS c FROM monitors WHERE public_id IN (?, ?)', [
      m1.id,
      m2.id,
    ]);
    expect(rows[0].c).toBe(0);
  });

  test('viewer cannot bulk operate (403)', async () => {
    if (!available) return;
    const owner = await registerOwner(created);
    const project = await createProject(owner.token, owner.orgPublicId);
    const m = await createMonitor(owner.token, owner.orgPublicId, project.id, 'V');

    // Create a viewer in the same org (downgrade via DB write).
    const viewerEmail = uniqueEmail();
    created.push(viewerEmail);
    const reg = await request(app)
      .post('/api/v1/auth/register')
      .send({ email: viewerEmail, password: PASSWORD, fullName: 'Viewer' });
    const viewerToken = reg.body.accessToken;
    const [vrow] = await db.query('SELECT id FROM users WHERE email = ?', [viewerEmail]);
    const [orow] = await db.query('SELECT id FROM organizations WHERE public_id = ?', [
      owner.orgPublicId,
    ]);
    await db.query(
      `INSERT INTO organization_members (organization_id, user_id, role, status)
       VALUES (?, ?, 'viewer', 'active')
       ON DUPLICATE KEY UPDATE role='viewer', status='active'`,
      [orow[0].id, vrow[0].id]
    );

    const res = await request(app)
      .post(
        `/api/v1/organizations/${owner.orgPublicId}/projects/${project.id}/monitors/bulk`
      )
      .set('Authorization', `Bearer ${viewerToken}`)
      .send({ action: 'pause', monitorIds: [m.id] });
    expect(res.status).toBe(403);
  });
});
