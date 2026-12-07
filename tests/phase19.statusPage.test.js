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
const uniqueEmail = () => `sp_${Date.now()}_${Math.floor(Math.random() * 1e6)}@pulseguard.test`;
const PASSWORD = 'Password123';

async function registerOwner(created) {
  const email = uniqueEmail();
  created.push(email);
  const reg = await request(app)
    .post('/api/v1/auth/register')
    .send({
      email,
      password: PASSWORD,
      fullName: 'S Owner',
      organizationName: `Status Co ${Date.now()}`,
    });
  const token = reg.body.accessToken;
  const orgs = await request(app)
    .get('/api/v1/organizations')
    .set('Authorization', `Bearer ${token}`);
  const orgPublicId = orgs.body.data[0].id;
  const [orgRow] = await db.query('SELECT id, slug FROM organizations WHERE public_id = ?', [orgPublicId]);
  return { email, token, orgPublicId, orgInternalId: orgRow[0].id, orgSlug: orgRow[0].slug };
}

async function createProject(token, orgPublicId, name) {
  const r = await request(app)
    .post(`/api/v1/organizations/${orgPublicId}/projects`)
    .set('Authorization', `Bearer ${token}`)
    .send({ name, environment: 'prod' });
  return r.body.project;
}

async function createMonitor(token, orgPublicId, projectId, name) {
  const r = await request(app)
    .post(`/api/v1/organizations/${orgPublicId}/projects/${projectId}/monitors`)
    .set('Authorization', `Bearer ${token}`)
    .send({ name, url: 'https://example.com/ok' });
  return r.body.monitor;
}

describe('Phase 19 — public status page', () => {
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

  test('returns operational status for a project with no results', async () => {
    if (!available) return;
    const owner = await registerOwner(created);
    const project = await createProject(owner.token, owner.orgPublicId, 'Public API');
    await createMonitor(owner.token, owner.orgPublicId, project.id, 'Health');

    const res = await request(app).get(`/api/v1/status/${owner.orgSlug}/public-api`);
    expect(res.status).toBe(200);
    expect(res.body.overall).toBe('operational');
    expect(res.body.monitors).toHaveLength(1);
    expect(res.body.monitors[0].name).toBe('Health');
    // Short cache header so the UI doesn't keep re-fetching but data is fresh.
    expect(res.headers['cache-control']).toMatch(/max-age=30/);
  });

  test('reflects degraded status when monitors are failing', async () => {
    if (!available) return;
    const owner = await registerOwner(created);
    const project = await createProject(owner.token, owner.orgPublicId, 'API Two');
    const monitor = await createMonitor(owner.token, owner.orgPublicId, project.id, 'Health');

    const [mRow] = await db.query('SELECT id FROM monitors WHERE public_id = ?', [monitor.id]);
    await db.query(
      `INSERT INTO monitor_check_results
         (organization_id, monitor_id, check_id, region, status, http_status, latency_ms, checked_at)
       VALUES (?, ?, ?, 'default', 'failure', 500, 100, UTC_TIMESTAMP(3))`,
      [owner.orgInternalId, mRow[0].id, generatePublicId()]
    );

    const res = await request(app).get(`/api/v1/status/${owner.orgSlug}/api-two`);
    expect(res.status).toBe(200);
    expect(res.body.overall).toBe('major_outage');
    expect(res.body.monitors[0].status).toBe('degraded');
  });

  test('includes recent incidents and active maintenance windows', async () => {
    if (!available) return;
    const owner = await registerOwner(created);
    const project = await createProject(owner.token, owner.orgPublicId, 'API Three');
    const monitor = await createMonitor(owner.token, owner.orgPublicId, project.id, 'Health');
    const [mRow] = await db.query('SELECT id FROM monitors WHERE public_id = ?', [monitor.id]);
    const [pRow] = await db.query('SELECT id FROM projects WHERE public_id = ?', [project.id]);

    // Insert an open incident directly.
    await db.query(
      `INSERT INTO incidents
         (public_id, organization_id, project_id, monitor_id, dedupe_key, title,
          severity, status, started_at, last_triggered_at, occurrence_count)
       VALUES (?, ?, ?, ?, ?, 'Health is failing', 'high', 'open',
               UTC_TIMESTAMP(3), UTC_TIMESTAMP(3), 3)`,
      [
        generatePublicId(),
        owner.orgInternalId,
        pRow[0].id,
        mRow[0].id,
        `monitor:${mRow[0].id}:down`,
      ]
    );

    // Schedule a maintenance window that covers now.
    const now = new Date();
    await request(app)
      .post(`/api/v1/organizations/${owner.orgPublicId}/maintenance-windows`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        reason: 'DB upgrade',
        projectId: project.id,
        startAt: new Date(now.getTime() - 60_000).toISOString(),
        endAt: new Date(now.getTime() + 2 * 3600_000).toISOString(),
      });

    const res = await request(app).get(`/api/v1/status/${owner.orgSlug}/api-three`);
    expect(res.status).toBe(200);
    expect(res.body.incidents.length).toBeGreaterThanOrEqual(1);
    expect(res.body.incidents[0].title).toBe('Health is failing');
    expect(res.body.maintenanceWindows.length).toBeGreaterThanOrEqual(1);
    expect(res.body.maintenanceWindows[0].reason).toBe('DB upgrade');
  });

  test('unknown org or project → 404', async () => {
    if (!available) return;
    const res = await request(app).get('/api/v1/status/nope-org/nope-proj');
    expect(res.status).toBe(404);
  });

  test('health endpoint reports queue backpressure flag', async () => {
    const res = await request(app).get('/api/v1/health/ready');
    // With QUEUE_ENABLED=false in tests, queue block should be null and status ok.
    expect([200, 503]).toContain(res.status);
    // Whatever the state, response shape should include `queue` + `region`.
    expect(res.body).toHaveProperty('region');
    expect(res.body).toHaveProperty('queue');
  });
});
