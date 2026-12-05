'use strict';

const request = require('supertest');
const { createApp } = require('../apps/api/src/app');
const { db } = require('../apps/api/src/db');
const { generatePublicId } = require('../apps/api/src/utils/ids');
const { evaluateAfterCheck } = require('../apps/api/src/modules/incidents/incidents.service');

async function databaseAvailable() {
  try {
    await db.query('SELECT 1');
    return true;
  } catch (_error) {
    return false;
  }
}

const app = createApp();
const uniqueEmail = () => `mw_${Date.now()}_${Math.floor(Math.random() * 1e6)}@pulseguard.test`;
const PASSWORD = 'Password123';

async function registerOwner(created) {
  const email = uniqueEmail();
  created.push(email);
  const reg = await request(app)
    .post('/api/v1/auth/register')
    .send({ email, password: PASSWORD, fullName: 'MW User' });
  const token = reg.body.accessToken;
  const orgs = await request(app).get('/api/v1/organizations').set('Authorization', `Bearer ${token}`);
  const orgPublicId = orgs.body.data[0].id;
  const [orgRow] = await db.query('SELECT id FROM organizations WHERE public_id = ?', [orgPublicId]);
  return { email, token, orgPublicId, orgInternalId: orgRow[0].id };
}

async function createProject(token, orgPublicId, suffix) {
  const r = await request(app)
    .post(`/api/v1/organizations/${orgPublicId}/projects`)
    .set('Authorization', `Bearer ${token}`)
    .send({ name: `MW Proj ${suffix}`, environment: 'prod' });
  return r.body.project;
}

async function createMonitor(token, orgPublicId, projectPublicId, suffix) {
  const r = await request(app)
    .post(`/api/v1/organizations/${orgPublicId}/projects/${projectPublicId}/monitors`)
    .set('Authorization', `Bearer ${token}`)
    .send({ name: `M-${suffix}`, url: `https://example.com/${suffix}` });
  return r.body.monitor;
}

async function insertFailure(monitorInternalId, organizationId) {
  await db.query(
    `INSERT INTO monitor_check_results
       (organization_id, monitor_id, check_id, region, status, http_status, latency_ms, checked_at)
     VALUES (?, ?, ?, 'default', 'failure', 500, 100, UTC_TIMESTAMP(3))`,
    [organizationId, monitorInternalId, generatePublicId()]
  );
}

describe('Phase 16 — maintenance windows CRUD', () => {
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

  test('owner can create, read, update, and delete an org-scoped window', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    const now = new Date();
    const create = await request(app)
      .post(`/api/v1/organizations/${user.orgPublicId}/maintenance-windows`)
      .set('Authorization', `Bearer ${user.token}`)
      .send({
        reason: 'DB upgrade',
        startAt: now.toISOString(),
        endAt: new Date(now.getTime() + 60 * 60 * 1000).toISOString(),
      });
    expect(create.status).toBe(201);
    expect(create.body.window.reason).toBe('DB upgrade');

    const list = await request(app)
      .get(`/api/v1/organizations/${user.orgPublicId}/maintenance-windows`)
      .set('Authorization', `Bearer ${user.token}`);
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBeGreaterThanOrEqual(1);

    const id = create.body.window.id;
    const upd = await request(app)
      .patch(`/api/v1/organizations/${user.orgPublicId}/maintenance-windows/${id}`)
      .set('Authorization', `Bearer ${user.token}`)
      .send({ reason: 'DB upgrade (extended)' });
    expect(upd.status).toBe(200);
    expect(upd.body.window.reason).toBe('DB upgrade (extended)');

    const del = await request(app)
      .delete(`/api/v1/organizations/${user.orgPublicId}/maintenance-windows/${id}`)
      .set('Authorization', `Bearer ${user.token}`);
    expect(del.status).toBe(204);
  });

  test('rejects endAt <= startAt', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    const now = new Date();
    const bad = await request(app)
      .post(`/api/v1/organizations/${user.orgPublicId}/maintenance-windows`)
      .set('Authorization', `Bearer ${user.token}`)
      .send({
        reason: 'Oops',
        startAt: now.toISOString(),
        endAt: new Date(now.getTime() - 1000).toISOString(),
      });
    expect(bad.status).toBe(400);
  });
});

describe('Phase 16 — maintenance windows suppress incidents', () => {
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

  test('a monitor inside an active window does NOT open an incident when failing', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    const project = await createProject(user.token, user.orgPublicId, 'A');
    const monitor = await createMonitor(user.token, user.orgPublicId, project.id, 'A');

    // Create a monitor-scoped window covering now.
    const now = new Date();
    await request(app)
      .post(`/api/v1/organizations/${user.orgPublicId}/maintenance-windows`)
      .set('Authorization', `Bearer ${user.token}`)
      .send({
        reason: 'Routine maintenance',
        monitorId: monitor.id,
        startAt: new Date(now.getTime() - 60_000).toISOString(),
        endAt: new Date(now.getTime() + 60 * 60 * 1000).toISOString(),
      });

    // Resolve the internal monitor id.
    const [mrows] = await db.query('SELECT id FROM monitors WHERE public_id = ?', [monitor.id]);
    const monitorInternalId = mrows[0].id;

    // Three consecutive failures would normally open an incident.
    for (let i = 0; i < 3; i += 1) {
      await insertFailure(monitorInternalId, user.orgInternalId);
    }
    const r = await evaluateAfterCheck({
      monitorId: monitorInternalId,
      organizationId: user.orgInternalId,
    });
    expect(r.action).toBe('none');

    const [inc] = await db.query('SELECT COUNT(*) AS c FROM incidents WHERE monitor_id = ?', [
      monitorInternalId,
    ]);
    expect(inc[0].c).toBe(0);
  });

  test('a project-scoped window suppresses every monitor in that project', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    const project = await createProject(user.token, user.orgPublicId, 'B');
    const m1 = await createMonitor(user.token, user.orgPublicId, project.id, 'B1');
    const m2 = await createMonitor(user.token, user.orgPublicId, project.id, 'B2');

    const now = new Date();
    await request(app)
      .post(`/api/v1/organizations/${user.orgPublicId}/maintenance-windows`)
      .set('Authorization', `Bearer ${user.token}`)
      .send({
        reason: 'Project-wide deploy',
        projectId: project.id,
        startAt: new Date(now.getTime() - 60_000).toISOString(),
        endAt: new Date(now.getTime() + 60 * 60 * 1000).toISOString(),
      });

    for (const mPublic of [m1.id, m2.id]) {
      const [rows] = await db.query('SELECT id FROM monitors WHERE public_id = ?', [mPublic]);
      const monitorInternalId = rows[0].id;
      for (let i = 0; i < 3; i += 1) {
        await insertFailure(monitorInternalId, user.orgInternalId);
      }
      await evaluateAfterCheck({
        monitorId: monitorInternalId,
        organizationId: user.orgInternalId,
      });
    }

    const [count] = await db.query(
      `SELECT COUNT(*) AS c FROM incidents WHERE organization_id = ? AND project_id =
         (SELECT id FROM projects WHERE public_id = ?)`,
      [user.orgInternalId, project.id]
    );
    expect(count[0].c).toBe(0);
  });

  test('without a window, the same scenario opens an incident (control)', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    const project = await createProject(user.token, user.orgPublicId, 'C');
    const monitor = await createMonitor(user.token, user.orgPublicId, project.id, 'C');
    const [rows] = await db.query('SELECT id FROM monitors WHERE public_id = ?', [monitor.id]);
    const monitorInternalId = rows[0].id;

    for (let i = 0; i < 3; i += 1) {
      await insertFailure(monitorInternalId, user.orgInternalId);
    }
    const r = await evaluateAfterCheck({
      monitorId: monitorInternalId,
      organizationId: user.orgInternalId,
    });
    expect(r.action).toBe('opened');
  });
});
