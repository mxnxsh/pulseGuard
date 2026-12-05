'use strict';

const request = require('supertest');
const crypto = require('node:crypto');
const { createApp } = require('../apps/api/src/app');
const { db } = require('../apps/api/src/db');
const { generatePublicId } = require('../apps/api/src/utils/ids');
const {
  enqueueForIncident,
  dispatcherTick,
  buildSlackForRow,
  buildWebhookForRow,
} = require('../apps/api/src/modules/notifications/notifications.service');
const slackProvider = require('../apps/api/src/modules/notifications/slackProvider');
const webhookProvider = require('../apps/api/src/modules/notifications/webhookProvider');
const emailProvider = require('../apps/api/src/modules/notifications/emailProvider');

async function databaseAvailable() {
  try {
    await db.query('SELECT 1');
    return true;
  } catch (_error) {
    return false;
  }
}

const app = createApp();
const uniqueEmail = () => `ch_${Date.now()}_${Math.floor(Math.random() * 1e6)}@pulseguard.test`;
const PASSWORD = 'Password123';

async function registerOwner(created) {
  const email = uniqueEmail();
  created.push(email);
  const reg = await request(app)
    .post('/api/v1/auth/register')
    .send({ email, password: PASSWORD, fullName: 'C User' });
  const token = reg.body.accessToken;
  const orgs = await request(app).get('/api/v1/organizations').set('Authorization', `Bearer ${token}`);
  const orgPublicId = orgs.body.data[0].id;
  const [orgRow] = await db.query('SELECT id FROM organizations WHERE public_id = ?', [orgPublicId]);
  return { email, token, orgPublicId, orgInternalId: orgRow[0].id };
}

async function insertIncident(orgInternalId) {
  const [proj] = await db.query(
    "INSERT INTO projects (public_id, organization_id, name, environment, status) VALUES (?, ?, 'P', 'p', 'active')",
    [generatePublicId(), orgInternalId]
  );
  const [mon] = await db.query(
    `INSERT INTO monitors
       (public_id, organization_id, project_id, name, target_url, method,
        interval_seconds, timeout_ms, expected_status_min, expected_status_max, status)
     VALUES (?, ?, ?, 'M', 'https://example.com', 'GET', 60, 5000, 200, 299, 'active')`,
    [generatePublicId(), orgInternalId, proj.insertId]
  );
  const [inc] = await db.query(
    `INSERT INTO incidents
       (public_id, organization_id, project_id, monitor_id, dedupe_key, title,
        severity, status, started_at, last_triggered_at, occurrence_count)
     VALUES (?, ?, ?, ?, ?, 'Down', 'high', 'open', UTC_TIMESTAMP(3), UTC_TIMESTAMP(3), 1)`,
    [generatePublicId(), orgInternalId, proj.insertId, mon.insertId, `monitor:${mon.insertId}:down`]
  );
  return { incidentId: inc.insertId, projectId: proj.insertId, monitorId: mon.insertId };
}

describe('Phase 16 — channel payload builders', () => {
  test('buildSlackForRow produces headline text + blocks on open', () => {
    const row = {
      incident_status: 'open',
      incident_title: 'Payments API down',
      incident_public_id: 'inc_abc',
    };
    const config = { webhookUrl: 'https://hooks.slack.com/services/T000/B000/XXX' };
    const payload = buildSlackForRow(row, config);
    expect(payload.webhookUrl).toBe(config.webhookUrl);
    expect(payload.text).toContain('Payments API down');
    expect(payload.text).toContain('rotating_light');
    expect(payload.blocks.length).toBeGreaterThan(0);
  });

  test('buildSlackForRow uses check-mark on resolved', () => {
    const payload = buildSlackForRow(
      { incident_status: 'resolved', incident_title: 'X', incident_public_id: 'inc_1' },
      { webhookUrl: 'https://hooks.slack.com/services/A/B/C' }
    );
    expect(payload.text).toContain('white_check_mark');
    expect(payload.text).toContain('resolved');
  });

  test('buildWebhookForRow serializes an incident payload with event type', () => {
    const payload = buildWebhookForRow(
      { incident_status: 'open', incident_title: 'T', incident_public_id: 'inc_1' },
      { url: 'https://example.com/hook', hmacSecret: 'a'.repeat(32) }
    );
    expect(payload.url).toBe('https://example.com/hook');
    expect(payload.body.event).toBe('incident.opened');
    expect(payload.body.incident.id).toBe('inc_1');
    expect(payload.hmacSecret).toBe('a'.repeat(32));
  });

  test('throws when config is missing required fields', () => {
    expect(() => buildSlackForRow({ incident_status: 'open' }, {})).toThrow(/webhookUrl/);
    expect(() => buildWebhookForRow({ incident_status: 'open' }, {})).toThrow(/url/);
  });
});

describe('Phase 16 — webhook signature', () => {
  test('sign() produces a deterministic sha256=<hex> signature', () => {
    const payload = Buffer.from('{"event":"test"}');
    const sig = webhookProvider.sign('secret-key-123', payload);
    expect(sig).toMatch(/^sha256=[a-f0-9]{64}$/);

    // Receiver side: recompute with the same secret + body.
    const expected =
      'sha256=' + crypto.createHmac('sha256', 'secret-key-123').update(payload).digest('hex');
    expect(sig).toBe(expected);
  });

  test('sign() differs for different secrets', () => {
    const a = webhookProvider.sign('s1', 'hello');
    const b = webhookProvider.sign('s2', 'hello');
    expect(a).not.toBe(b);
  });
});

describe('Phase 16 — dispatcher routes by channel type', () => {
  let available = false;
  const created = [];

  beforeAll(async () => {
    available = await databaseAvailable();
  });

  afterAll(async () => {
    slackProvider.setProvider(null);
    webhookProvider.setProvider(null);
    emailProvider.setProvider(null);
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

  test('a slack channel and a webhook channel are each dispatched correctly', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    const { incidentId } = await insertIncident(user.orgInternalId);

    await db.query(
      `INSERT INTO notification_channels
         (organization_id, name, channel_type, config_encrypted, enabled)
       VALUES (?, 'Slack', 'slack', ?, 1),
              (?, 'Webhook', 'webhook', ?, 1)`,
      [
        user.orgInternalId,
        JSON.stringify({ webhookUrl: 'https://hooks.slack.com/services/T/B/X' }),
        user.orgInternalId,
        JSON.stringify({ url: 'https://example.com/hook', hmacSecret: 'topsecretkey1234' }),
      ]
    );

    const slackSends = [];
    const webhookSends = [];
    slackProvider.setProvider({
      async send(payload) {
        slackSends.push(payload);
        return { ok: true, providerResponse: 'slack:200' };
      },
    });
    webhookProvider.setProvider({
      async send(payload) {
        webhookSends.push(payload);
        return { ok: true, providerResponse: 'webhook:200' };
      },
    });

    await enqueueForIncident({
      incidentId,
      organizationId: user.orgInternalId,
      eventType: 'incident_opened',
    });

    const tick = await dispatcherTick();
    expect(tick.processed).toBeGreaterThanOrEqual(2);

    const slackForUs = slackSends.find(
      (p) => p.webhookUrl === 'https://hooks.slack.com/services/T/B/X'
    );
    const webhookForUs = webhookSends.find((p) => p.url === 'https://example.com/hook');
    expect(slackForUs).toBeDefined();
    expect(webhookForUs).toBeDefined();
    expect(webhookForUs.hmacSecret).toBe('topsecretkey1234');
  });
});

describe('Phase 16 — channel API (slack + webhook)', () => {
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

  test('creates a slack channel; webhook URL is redacted on read', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    const create = await request(app)
      .post(`/api/v1/organizations/${user.orgPublicId}/notification-channels`)
      .set('Authorization', `Bearer ${user.token}`)
      .send({
        name: 'Slack-Ops',
        type: 'slack',
        config: { webhookUrl: 'https://hooks.slack.com/services/T000/B000/XYZ123' },
      });
    expect(create.status).toBe(201);
    expect(create.body.channel.type).toBe('slack');
    expect(create.body.channel.config.webhookUrl).toMatch(/hooks\.slack\.com/);
    expect(create.body.channel.config.webhookUrl).not.toContain('XYZ123');
  });

  test('rejects http:// slack webhook (https-only)', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    const bad = await request(app)
      .post(`/api/v1/organizations/${user.orgPublicId}/notification-channels`)
      .set('Authorization', `Bearer ${user.token}`)
      .send({
        name: 'Bad',
        type: 'slack',
        config: { webhookUrl: 'http://hooks.slack.com/services/T/B/X' },
      });
    expect(bad.status).toBe(400);
  });

  test('creates a webhook channel; hmacSecret is NOT echoed in the response', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    const create = await request(app)
      .post(`/api/v1/organizations/${user.orgPublicId}/notification-channels`)
      .set('Authorization', `Bearer ${user.token}`)
      .send({
        name: 'Hook',
        type: 'webhook',
        config: { url: 'https://example.com/pulseguard', hmacSecret: 'strong-secret-123456' },
      });
    expect(create.status).toBe(201);
    expect(create.body.channel.config.hmacConfigured).toBe(true);
    expect(create.body.channel.config.hmacSecret).toBeUndefined();
    expect(JSON.stringify(create.body)).not.toContain('strong-secret-123456');
  });

  test('webhook hmacSecret min-length enforced', async () => {
    if (!available) return;
    const user = await registerOwner(created);
    const bad = await request(app)
      .post(`/api/v1/organizations/${user.orgPublicId}/notification-channels`)
      .set('Authorization', `Bearer ${user.token}`)
      .send({
        name: 'Hook',
        type: 'webhook',
        config: { url: 'https://example.com/hook', hmacSecret: 'short' },
      });
    expect(bad.status).toBe(400);
  });
});
