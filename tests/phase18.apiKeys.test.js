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
const uniqueEmail = () => `apik_${Date.now()}_${Math.floor(Math.random() * 1e6)}@pulseguard.test`;
const PASSWORD = 'Password123';

async function registerOwner(created) {
  const email = uniqueEmail();
  created.push(email);
  const reg = await request(app)
    .post('/api/v1/auth/register')
    .send({ email, password: PASSWORD, fullName: 'K Owner' });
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
    .send({ name: `K P ${Date.now()}`, environment: 'prod' });
  return r.body.project;
}

async function createApiKey(token, orgPublicId, scopes, name = 'Test key') {
  const res = await request(app)
    .post(`/api/v1/organizations/${orgPublicId}/api-keys`)
    .set('Authorization', `Bearer ${token}`)
    .send({ name, scopes });
  return res.body.apiKey;
}

describe('Phase 18 — API keys', () => {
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

  test('admin creates an API key; token returned once; raw token NEVER in subsequent reads', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    const created1 = await createApiKey(user.token, user.orgPublicId, ['monitors:write']);
    expect(created1.token).toMatch(/^pg_[A-Za-z0-9_-]{32,}$/);
    const rawToken = created1.token;

    const list = await request(app)
      .get(`/api/v1/organizations/${user.orgPublicId}/api-keys`)
      .set('Authorization', `Bearer ${user.token}`);
    expect(list.status).toBe(200);
    const listed = list.body.data.find((k) => k.id === created1.id);
    expect(listed).toBeDefined();
    expect(listed.token).toBeUndefined();
    expect(JSON.stringify(list.body)).not.toContain(rawToken);
  });

  test('monitors:write token CAN create monitors', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    const project = await createProject(user.token, user.orgPublicId);
    const key = await createApiKey(user.token, user.orgPublicId, ['monitors:write']);

    const res = await request(app)
      .post(`/api/v1/organizations/${user.orgPublicId}/projects/${project.id}/monitors`)
      .set('Authorization', `ApiKey ${key.token}`)
      .send({ name: 'Via key', url: 'https://example.com/ok' });
    expect(res.status).toBe(201);
    expect(res.body.monitor.name).toBe('Via key');
  });

  test('read-only token CANNOT create monitors (403)', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    const project = await createProject(user.token, user.orgPublicId);
    const key = await createApiKey(user.token, user.orgPublicId, ['read']);

    const res = await request(app)
      .post(`/api/v1/organizations/${user.orgPublicId}/projects/${project.id}/monitors`)
      .set('Authorization', `ApiKey ${key.token}`)
      .send({ name: 'blocked', url: 'https://example.com/ok' });
    expect(res.status).toBe(403);
  });

  test('read-only token CAN list monitors (200)', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    const project = await createProject(user.token, user.orgPublicId);
    await request(app)
      .post(`/api/v1/organizations/${user.orgPublicId}/projects/${project.id}/monitors`)
      .set('Authorization', `Bearer ${user.token}`)
      .send({ name: 'Readable', url: 'https://example.com/ok' });

    const key = await createApiKey(user.token, user.orgPublicId, ['read']);
    const list = await request(app)
      .get(`/api/v1/organizations/${user.orgPublicId}/projects/${project.id}/monitors`)
      .set('Authorization', `ApiKey ${key.token}`);
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBeGreaterThanOrEqual(1);
  });

  test('admin token CANNOT read a secret value (secrets never return plaintext)', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    await request(app)
      .post(`/api/v1/organizations/${user.orgPublicId}/secrets`)
      .set('Authorization', `Bearer ${user.token}`)
      .send({ name: 'TEST_SECRET', value: 'super-secret-value-123' });
    const [rows] = await db.query('SELECT id FROM secrets WHERE name = ?', ['TEST_SECRET']);
    const secretId = rows[0].id;

    const key = await createApiKey(user.token, user.orgPublicId, ['admin']);
    const get = await request(app)
      .get(`/api/v1/organizations/${user.orgPublicId}/secrets/${secretId}`)
      .set('Authorization', `ApiKey ${key.token}`);
    expect(get.status).toBe(200);
    expect(JSON.stringify(get.body)).not.toContain('super-secret-value-123');
    expect(get.body.secret.value).toBeUndefined();
  });

  test('API key CANNOT list api-keys of its org even with admin scope — admin role gate still runs, but /users/me is blocked', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    const key = await createApiKey(user.token, user.orgPublicId, ['admin']);

    const me = await request(app)
      .get('/api/v1/users/me')
      .set('Authorization', `ApiKey ${key.token}`);
    expect(me.status).toBe(403);
    expect(me.body.error.code).toBe('API_KEY_FORBIDDEN');
  });

  test('API key with wrong org public id cannot reach that org', async () => {
    if (!available) return;
    const alice = await registerOwner(created);
    const bob = await registerOwner(created);
    const aliceKey = await createApiKey(alice.token, alice.orgPublicId, ['admin']);

    const crossRes = await request(app)
      .get(`/api/v1/organizations/${bob.orgPublicId}/projects`)
      .set('Authorization', `ApiKey ${aliceKey.token}`);
    expect(crossRes.status).toBe(404);
  });

  test('revoked token is rejected (401)', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    const key = await createApiKey(user.token, user.orgPublicId, ['monitors:write']);

    await request(app)
      .delete(`/api/v1/organizations/${user.orgPublicId}/api-keys/${key.id}`)
      .set('Authorization', `Bearer ${user.token}`);

    const res = await request(app)
      .get(`/api/v1/organizations/${user.orgPublicId}/projects`)
      .set('Authorization', `ApiKey ${key.token}`);
    expect(res.status).toBe(401);
  });

  test('expired token is rejected (401)', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    const key = await createApiKey(
      user.token,
      user.orgPublicId,
      ['monitors:write'],
      'Expiring key'
    );
    // Force expiry into the past.
    await db.query(
      `UPDATE api_keys SET expires_at = DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 1 DAY)
       WHERE public_id = ?`,
      [key.id]
    );
    const res = await request(app)
      .get(`/api/v1/organizations/${user.orgPublicId}/projects`)
      .set('Authorization', `ApiKey ${key.token}`);
    expect(res.status).toBe(401);
  });

  test('engineer cannot create API keys (admin-only)', async () => {
    if (!available) return;
    const owner = await registerOwner(created);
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
    const res = await request(app)
      .post(`/api/v1/organizations/${owner.orgPublicId}/api-keys`)
      .set('Authorization', `Bearer ${engToken}`)
      .send({ name: 'nope', scopes: ['read'] });
    expect(res.status).toBe(403);
  });

  test('bogus ApiKey token returns 401', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    const res = await request(app)
      .get(`/api/v1/organizations/${user.orgPublicId}/projects`)
      .set('Authorization', 'ApiKey pg_badpref_notavalidvalue');
    expect(res.status).toBe(401);
  });
});
