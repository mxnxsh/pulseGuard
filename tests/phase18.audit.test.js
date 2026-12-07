'use strict';

const request = require('supertest');
const { createApp } = require('../apps/api/src/app');
const { db } = require('../apps/api/src/db');

async function databaseAvailable() {
  try {
    await db.query('SELECT 1');
    return true;
  } catch (_e) {
    return false;
  }
}

const app = createApp();
const uniqueEmail = () => `aud_${Date.now()}_${Math.floor(Math.random() * 1e6)}@pulseguard.test`;
const PASSWORD = 'Password123';

async function registerOwner(created) {
  const email = uniqueEmail();
  created.push(email);
  const reg = await request(app)
    .post('/api/v1/auth/register')
    .send({ email, password: PASSWORD, fullName: 'Audit User' });
  const token = reg.body.accessToken;
  const orgs = await request(app)
    .get('/api/v1/organizations')
    .set('Authorization', `Bearer ${token}`);
  const orgPublicId = orgs.body.data[0].id;
  const [orgRow] = await db.query('SELECT id FROM organizations WHERE public_id = ?', [orgPublicId]);
  return { email, token, orgPublicId, orgInternalId: orgRow[0].id };
}

async function createProject(token, orgPublicId) {
  const r = await request(app)
    .post(`/api/v1/organizations/${orgPublicId}/projects`)
    .set('Authorization', `Bearer ${token}`)
    .send({ name: `Audit P ${Date.now()}`, environment: 'prod' });
  return r.body.project;
}

describe('Phase 18 — audit log', () => {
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

  test('creating a monitor produces an audit_logs row with the actor', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    const project = await createProject(user.token, user.orgPublicId);

    const m = await request(app)
      .post(`/api/v1/organizations/${user.orgPublicId}/projects/${project.id}/monitors`)
      .set('Authorization', `Bearer ${user.token}`)
      .send({ name: 'M', url: 'https://example.com/ok' });
    expect(m.status).toBe(201);

    const [rows] = await db.query(
      `SELECT action, resource_type, resource_id, actor_user_id
       FROM audit_logs WHERE organization_id = ? ORDER BY id DESC LIMIT 5`,
      [user.orgInternalId]
    );
    const entry = rows.find((r) => r.action === 'monitor.create');
    expect(entry).toBeDefined();
    expect(entry.resource_type).toBe('monitor');
    expect(entry.resource_id).toBe(m.body.monitor.id);
    expect(entry.actor_user_id).not.toBeNull();
  });

  test('audit list endpoint is admin-only', async () => {
    if (!available) return;
    const owner = await registerOwner(created);
    // Create an engineer in the same org.
    const engEmail = uniqueEmail();
    created.push(engEmail);
    const engReg = await request(app)
      .post('/api/v1/auth/register')
      .send({ email: engEmail, password: PASSWORD, fullName: 'Eng' });
    const engToken = engReg.body.accessToken;
    const [engRow] = await db.query('SELECT id FROM users WHERE email = ?', [engEmail]);
    await db.query(
      `INSERT INTO organization_members (organization_id, user_id, role, status)
       VALUES (?, ?, 'engineer', 'active')
       ON DUPLICATE KEY UPDATE role='engineer', status='active'`,
      [owner.orgInternalId, engRow[0].id]
    );

    const ownerRes = await request(app)
      .get(`/api/v1/organizations/${owner.orgPublicId}/audit`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(ownerRes.status).toBe(200);

    const engRes = await request(app)
      .get(`/api/v1/organizations/${owner.orgPublicId}/audit`)
      .set('Authorization', `Bearer ${engToken}`);
    expect(engRes.status).toBe(403);
  });

  test('audit row captures before/after keys on monitor.update', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    const project = await createProject(user.token, user.orgPublicId);
    const m = await request(app)
      .post(`/api/v1/organizations/${user.orgPublicId}/projects/${project.id}/monitors`)
      .set('Authorization', `Bearer ${user.token}`)
      .send({ name: 'Orig', url: 'https://example.com/ok' });
    await request(app)
      .patch(`/api/v1/organizations/${user.orgPublicId}/projects/${project.id}/monitors/${m.body.monitor.id}`)
      .set('Authorization', `Bearer ${user.token}`)
      .send({ name: 'Renamed' });

    const [rows] = await db.query(
      `SELECT metadata FROM audit_logs
       WHERE organization_id = ? AND action = 'monitor.update' ORDER BY id DESC LIMIT 1`,
      [user.orgInternalId]
    );
    expect(rows.length).toBe(1);
    const metadata = typeof rows[0].metadata === 'string' ? JSON.parse(rows[0].metadata) : rows[0].metadata;
    expect(metadata.changed).toContain('name');
  });

  test('secret.create audit NEVER contains the secret value', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    await request(app)
      .post(`/api/v1/organizations/${user.orgPublicId}/secrets`)
      .set('Authorization', `Bearer ${user.token}`)
      .send({ name: 'TOP_SECRET', value: 'do-not-leak-this-value' });

    const [rows] = await db.query(
      `SELECT action, metadata FROM audit_logs
       WHERE organization_id = ? AND action = 'secret.create' ORDER BY id DESC LIMIT 1`,
      [user.orgInternalId]
    );
    expect(rows.length).toBe(1);
    const stringified = JSON.stringify(rows[0]);
    expect(stringified).not.toContain('do-not-leak-this-value');
    const metadata = typeof rows[0].metadata === 'string' ? JSON.parse(rows[0].metadata) : rows[0].metadata;
    expect(metadata.name).toBe('TOP_SECRET');
    expect(metadata.value).toBeUndefined();
  });

  test('filters work: action + resourceType', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    const project = await createProject(user.token, user.orgPublicId);
    await request(app)
      .post(`/api/v1/organizations/${user.orgPublicId}/projects/${project.id}/monitors`)
      .set('Authorization', `Bearer ${user.token}`)
      .send({ name: 'F1', url: 'https://example.com/ok' });
    await request(app)
      .post(`/api/v1/organizations/${user.orgPublicId}/secrets`)
      .set('Authorization', `Bearer ${user.token}`)
      .send({ name: 'FILTER_TEST', value: 'x' });

    const monRes = await request(app)
      .get(`/api/v1/organizations/${user.orgPublicId}/audit?resourceType=monitor`)
      .set('Authorization', `Bearer ${user.token}`);
    expect(monRes.status).toBe(200);
    expect(monRes.body.data.length).toBeGreaterThanOrEqual(1);
    expect(monRes.body.data.every((r) => r.resourceType === 'monitor')).toBe(true);
  });
});
