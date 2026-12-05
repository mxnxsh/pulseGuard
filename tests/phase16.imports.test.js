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
const uniqueEmail = () => `imp_${Date.now()}_${Math.floor(Math.random() * 1e6)}@pulseguard.test`;
const PASSWORD = 'Password123';

async function registerOwner(created) {
  const email = uniqueEmail();
  created.push(email);
  const reg = await request(app)
    .post('/api/v1/auth/register')
    .send({ email, password: PASSWORD, fullName: 'Imp User' });
  const token = reg.body.accessToken;
  const orgs = await request(app).get('/api/v1/organizations').set('Authorization', `Bearer ${token}`);
  return { email, token, orgPublicId: orgs.body.data[0].id };
}

async function createProject(token, orgPublicId) {
  const r = await request(app)
    .post(`/api/v1/organizations/${orgPublicId}/projects`)
    .set('Authorization', `Bearer ${token}`)
    .send({ name: `Imp P ${Date.now()}`, environment: 'prod' });
  return r.body.project;
}

describe('Phase 16 — bulk import API', () => {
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

  test('preview cURL → commit creates a monitor', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    const project = await createProject(user.token, user.orgPublicId);

    const preview = await request(app)
      .post(
        `/api/v1/organizations/${user.orgPublicId}/projects/${project.id}/imports/preview`
      )
      .set('Authorization', `Bearer ${user.token}`)
      .send({
        source: 'curl',
        content:
          "curl -X POST https://example.com/api/orders -H 'Content-Type: application/json' -d '{\"ok\":true}'",
      });
    expect(preview.status).toBe(200);
    expect(preview.body.candidates).toHaveLength(1);
    expect(preview.body.candidates[0].method).toBe('POST');

    const commit = await request(app)
      .post(
        `/api/v1/organizations/${user.orgPublicId}/projects/${project.id}/imports/commit`
      )
      .set('Authorization', `Bearer ${user.token}`)
      .send({ candidates: preview.body.candidates });
    expect(commit.status).toBe(201);
    expect(commit.body.counts.created).toBe(1);
    expect(commit.body.failed).toHaveLength(0);
  });

  test('preview OpenAPI → commit bulk-creates monitors', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    const project = await createProject(user.token, user.orgPublicId);
    const spec = `
openapi: 3.0.0
info: { title: API, version: 1 }
servers: [{ url: "https://api.example.com" }]
paths:
  /health:
    get: { responses: { "200": { description: ok } } }
  /ping:
    get: { responses: { "200": { description: ok } } }
  /orders:
    post:
      requestBody:
        content:
          application/json:
            example: { name: "x" }
      responses: { "201": { description: created } }
`;
    const preview = await request(app)
      .post(
        `/api/v1/organizations/${user.orgPublicId}/projects/${project.id}/imports/preview`
      )
      .set('Authorization', `Bearer ${user.token}`)
      .send({ source: 'openapi', content: spec });
    expect(preview.status).toBe(200);
    expect(preview.body.candidates).toHaveLength(3);

    const commit = await request(app)
      .post(
        `/api/v1/organizations/${user.orgPublicId}/projects/${project.id}/imports/commit`
      )
      .set('Authorization', `Bearer ${user.token}`)
      .send({ candidates: preview.body.candidates });
    expect(commit.status).toBe(201);
    expect(commit.body.counts.created).toBe(3);
  });

  test('preview Postman v2.1 returns candidates', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    const project = await createProject(user.token, user.orgPublicId);
    const collection = JSON.stringify({
      info: { name: 'c', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
      variable: [{ key: 'baseUrl', value: 'https://p.example.com' }],
      item: [
        {
          name: 'Ping',
          request: { method: 'GET', url: { raw: '{{baseUrl}}/ping' } },
        },
      ],
    });
    const preview = await request(app)
      .post(
        `/api/v1/organizations/${user.orgPublicId}/projects/${project.id}/imports/preview`
      )
      .set('Authorization', `Bearer ${user.token}`)
      .send({ source: 'postman', content: collection });
    expect(preview.status).toBe(200);
    expect(preview.body.candidates[0].url).toBe('https://p.example.com/ping');
  });

  test('invalid curl returns 400 with a parse-error code', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    const project = await createProject(user.token, user.orgPublicId);
    const res = await request(app)
      .post(
        `/api/v1/organizations/${user.orgPublicId}/projects/${project.id}/imports/preview`
      )
      .set('Authorization', `Bearer ${user.token}`)
      .send({ source: 'curl', content: 'curl -X POST' });
    expect(res.status).toBe(400);
    expect(res.body.error?.code).toBe('IMPORT_PARSE_ERROR');
  });
});
