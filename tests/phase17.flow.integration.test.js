'use strict';

/**
 * Phase 17 — flow end-to-end integration tests.
 *
 * Spins up a local HTTP test server that accepts:
 *   POST /login  { user, pass } → { token: 'tok-xyz' }
 *   GET  /me     Authorization: Bearer tok-xyz → { user: 'alice' }
 * so we can run a 2-step flow "login → use token" and assert the token was
 * threaded through via extract_vars + template substitution.
 *
 * Also covers:
 *   - A single-step flow with a pre-request script that HMAC-signs the body.
 *   - Flow incident lifecycle (3 consecutive failures → opened; 2 successes → resolved).
 */

const http = require('http');
const crypto = require('node:crypto');
const request = require('supertest');
const { createApp } = require('../apps/api/src/app');
const { db } = require('../apps/api/src/db');
const { generatePublicId } = require('../apps/api/src/utils/ids');
const { processFlowJob } = require('../apps/worker/src/processors/flowProcessor');
const {
  evaluateAfterFlowCheck,
} = require('../apps/api/src/modules/incidents/incidents.service');

async function databaseAvailable() {
  try {
    await db.query('SELECT 1');
    return true;
  } catch (_e) {
    return false;
  }
}

const app = createApp();
const uniqueEmail = () => `flow_${Date.now()}_${Math.floor(Math.random() * 1e6)}@pulseguard.test`;
const PASSWORD = 'Password123';

async function registerOwner(created) {
  const email = uniqueEmail();
  created.push(email);
  const reg = await request(app)
    .post('/api/v1/auth/register')
    .send({ email, password: PASSWORD, fullName: 'F User' });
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
    .send({ name: `Flow P ${Date.now()}`, environment: 'prod' });
  return r.body.project;
}

function startTestServer() {
  const expectedHmac = { secret: 'top-secret-signing-key', lastSignature: null };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/login') {
        try {
          const parsed = JSON.parse(body);
          if (parsed.user && parsed.pass) {
            res.writeHead(200, { 'Content-Type': 'application/json', 'x-trace-id': 'tr-abc' });
            res.end(JSON.stringify({ token: 'tok-xyz', user: parsed.user }));
            return;
          }
        } catch (_e) {
          // fallthrough
        }
        res.writeHead(400).end();
        return;
      }
      if (req.method === 'GET' && req.url === '/me') {
        const auth = req.headers.authorization || '';
        if (auth === 'Bearer tok-xyz') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ user: 'alice', ok: true }));
          return;
        }
        res.writeHead(401).end();
        return;
      }
      if (req.method === 'POST' && req.url === '/signed') {
        const sig = req.headers['x-signature'];
        expectedHmac.lastSignature = sig;
        const expected = crypto
          .createHmac('sha256', expectedHmac.secret)
          .update(body)
          .digest('hex');
        if (sig === expected) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(401).end(JSON.stringify({ error: 'bad signature', got: sig, expected }));
        return;
      }
      if (req.method === 'GET' && req.url === '/healthy') {
        res.writeHead(200).end();
        return;
      }
      if (req.method === 'GET' && req.url === '/down') {
        res.writeHead(500).end();
        return;
      }
      res.writeHead(404).end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

describe('Phase 17 — 2-step flow end-to-end', () => {
  let available = false;
  let target;
  const created = [];

  beforeAll(async () => {
    available = await databaseAvailable();
    if (!available) return;
    target = await startTestServer();
  });

  afterAll(async () => {
    if (target) target.server.close();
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

  test('login → extract token → call /me with Bearer token', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    const project = await createProject(user.token, user.orgPublicId);
    const base = `http://127.0.0.1:${target.port}`;

    const createRes = await request(app)
      .post(`/api/v1/organizations/${user.orgPublicId}/projects/${project.id}/flows`)
      .set('Authorization', `Bearer ${user.token}`)
      .send({
        name: 'Login + /me',
        intervalSeconds: 60,
        timeoutMs: 5000,
        steps: [
          {
            name: 'login',
            method: 'POST',
            url: `${base}/login`,
            requestHeaders: { 'content-type': 'application/json' },
            requestBody: JSON.stringify({ user: 'alice', pass: 'pw' }),
            extractVars: { token: { source: 'body', path: '$.token' } },
            assertions: [{ type: 'status', operator: 'eq', expected: '200' }],
          },
          {
            name: 'me',
            method: 'GET',
            url: `${base}/me`,
            requestHeaders: { authorization: 'Bearer ${{steps.login.token}}' },
            assertions: [
              { type: 'status', operator: 'eq', expected: '200' },
              { type: 'json_path', target: '$.ok', operator: 'eq', expected: 'true' },
            ],
          },
        ],
      });
    expect(createRes.status).toBe(201);
    const flow = createRes.body.flow;
    expect(flow.steps).toHaveLength(2);

    // Run the flow directly (no queue needed for the test).
    const [rows] = await db.query('SELECT id FROM flows WHERE public_id = ?', [flow.id]);
    const flowInternalId = rows[0].id;

    const checkId = generatePublicId();
    const result = await processFlowJob({
      data: { flowId: flowInternalId, organizationId: user.orgInternalId, checkId },
    });
    expect(result.inserted).toBe(true);
    expect(result.status).toBe('success');

    // Step results persisted.
    const [stepRes] = await db.query(
      `SELECT fsr.step_order, fsr.status, fsr.http_status, fsr.extracted_vars
       FROM flow_step_results fsr
       JOIN flow_check_results fcr ON fcr.id = fsr.flow_check_id
       WHERE fcr.check_id = ? ORDER BY fsr.step_order`,
      [checkId]
    );
    expect(stepRes).toHaveLength(2);
    expect(stepRes[0].status).toBe('success');
    expect(stepRes[1].status).toBe('success');
    // mysql2 returns JSON columns as parsed objects already.
    const extracted =
      typeof stepRes[0].extracted_vars === 'string'
        ? JSON.parse(stepRes[0].extracted_vars)
        : stepRes[0].extracted_vars;
    expect(extracted.token).toBe('tok-xyz');
  });
});

describe('Phase 17 — pre-request script HMAC-signs the body', () => {
  let available = false;
  let target;
  const created = [];

  beforeAll(async () => {
    available = await databaseAvailable();
    if (!available) return;
    target = await startTestServer();
  });

  afterAll(async () => {
    if (target) target.server.close();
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

  test('script HMAC-signs the body and the server verifies', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    const project = await createProject(user.token, user.orgPublicId);
    const base = `http://127.0.0.1:${target.port}`;

    // Create a secret containing the HMAC signing key.
    await request(app)
      .post(`/api/v1/organizations/${user.orgPublicId}/secrets`)
      .set('Authorization', `Bearer ${user.token}`)
      .send({ name: 'HMAC_KEY', value: 'top-secret-signing-key' });

    const createRes = await request(app)
      .post(`/api/v1/organizations/${user.orgPublicId}/projects/${project.id}/flows`)
      .set('Authorization', `Bearer ${user.token}`)
      .send({
        name: 'Signed POST',
        intervalSeconds: 60,
        timeoutMs: 5000,
        steps: [
          {
            name: 'signedCall',
            method: 'POST',
            url: `${base}/signed`,
            requestHeaders: { 'content-type': 'application/json' },
            requestBody: '{"order":"abc","amount":100}',
            preScript: `
              const key = secrets.get('HMAC_KEY');
              const sig = crypto.hmacSha256(key, request.body);
              request.headers['x-signature'] = sig;
            `,
            assertions: [{ type: 'status', operator: 'eq', expected: '200' }],
          },
        ],
      });
    expect(createRes.status).toBe(201);

    const [rows] = await db.query('SELECT id FROM flows WHERE public_id = ?', [
      createRes.body.flow.id,
    ]);
    const checkId = generatePublicId();
    const result = await processFlowJob({
      data: { flowId: rows[0].id, organizationId: user.orgInternalId, checkId },
    });
    expect(result.status).toBe('success');
  }, 15000);
});

describe('Phase 17 — flow incident lifecycle', () => {
  let available = false;
  let target;
  const created = [];

  beforeAll(async () => {
    available = await databaseAvailable();
    if (!available) return;
    target = await startTestServer();
  });

  afterAll(async () => {
    if (target) target.server.close();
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

  test('3 consecutive failures opens an incident; 2 successes resolves it', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    const project = await createProject(user.token, user.orgPublicId);
    const base = `http://127.0.0.1:${target.port}`;

    // Create a flow with a single step hitting /down (500).
    const createRes = await request(app)
      .post(`/api/v1/organizations/${user.orgPublicId}/projects/${project.id}/flows`)
      .set('Authorization', `Bearer ${user.token}`)
      .send({
        name: 'Health flow',
        intervalSeconds: 60,
        timeoutMs: 5000,
        steps: [{ name: 'ping', method: 'GET', url: `${base}/down` }],
      });
    const [rows] = await db.query('SELECT id FROM flows WHERE public_id = ?', [
      createRes.body.flow.id,
    ]);
    const flowId = rows[0].id;

    // Run 3 failing jobs.
    for (let i = 0; i < 3; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await processFlowJob({
        data: {
          flowId,
          organizationId: user.orgInternalId,
          checkId: generatePublicId(),
        },
      });
    }
    // evaluateAfterFlowCheck runs inside processFlowJob, so the third call
    // should have opened the incident.
    const [open] = await db.query(
      `SELECT COUNT(*) AS c FROM incidents WHERE flow_id = ? AND status = 'open'`,
      [flowId]
    );
    expect(open[0].c).toBe(1);

    // Flip the step to a healthy URL and run 2 successes.
    await db.query(
      `UPDATE flow_steps SET url = ? WHERE flow_id = ? AND step_order = 1`,
      [`${base}/healthy`, flowId]
    );
    for (let i = 0; i < 2; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await processFlowJob({
        data: {
          flowId,
          organizationId: user.orgInternalId,
          checkId: generatePublicId(),
        },
      });
    }
    const [resolved] = await db.query(
      `SELECT COUNT(*) AS c FROM incidents WHERE flow_id = ? AND status = 'resolved'`,
      [flowId]
    );
    expect(resolved[0].c).toBe(1);
  }, 20000);

  test('maintenance window suppresses flow incident open', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    const project = await createProject(user.token, user.orgPublicId);
    const base = `http://127.0.0.1:${target.port}`;

    // Project-scoped maintenance window covering now.
    const now = new Date();
    await request(app)
      .post(`/api/v1/organizations/${user.orgPublicId}/maintenance-windows`)
      .set('Authorization', `Bearer ${user.token}`)
      .send({
        reason: 'planned',
        projectId: project.id,
        startAt: new Date(now.getTime() - 60_000).toISOString(),
        endAt: new Date(now.getTime() + 60 * 60 * 1000).toISOString(),
      });

    const createRes = await request(app)
      .post(`/api/v1/organizations/${user.orgPublicId}/projects/${project.id}/flows`)
      .set('Authorization', `Bearer ${user.token}`)
      .send({
        name: 'Health flow',
        intervalSeconds: 60,
        timeoutMs: 5000,
        steps: [{ name: 'ping', method: 'GET', url: `${base}/down` }],
      });
    const [rows] = await db.query('SELECT id FROM flows WHERE public_id = ?', [
      createRes.body.flow.id,
    ]);
    const flowId = rows[0].id;

    for (let i = 0; i < 3; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await processFlowJob({
        data: {
          flowId,
          organizationId: user.orgInternalId,
          checkId: generatePublicId(),
        },
      });
    }
    const [open] = await db.query(
      `SELECT COUNT(*) AS c FROM incidents WHERE flow_id = ?`,
      [flowId]
    );
    expect(open[0].c).toBe(0);

    // The evaluator alone also respects the window when called with no
    // check result (defensive — e.g. called from a different code path).
    const r = await evaluateAfterFlowCheck({
      flowId,
      organizationId: user.orgInternalId,
    });
    expect(['none', 'incremented']).toContain(r.action);
  }, 20000);
});
