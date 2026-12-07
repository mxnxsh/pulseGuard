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
const uniqueEmail = () => `inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}@pulseguard.test`;
const PASSWORD = 'Password123';

async function registerOwner(created) {
  const email = uniqueEmail();
  created.push(email);
  const reg = await request(app)
    .post('/api/v1/auth/register')
    .send({ email, password: PASSWORD, fullName: 'Inv Owner' });
  const token = reg.body.accessToken;
  const orgs = await request(app)
    .get('/api/v1/organizations')
    .set('Authorization', `Bearer ${token}`);
  const orgPublicId = orgs.body.data[0].id;
  const [orgRow] = await db.query('SELECT id FROM organizations WHERE public_id = ?', [orgPublicId]);
  return { email, token, orgPublicId, orgInternalId: orgRow[0].id };
}

describe('Phase 18 — member invites', () => {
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

  test('owner invites a new email → invitee accepts with password+fullName → becomes member', async () => {
    if (!available) return;
    const alice = await registerOwner(created);
    const bobEmail = uniqueEmail();
    created.push(bobEmail);

    const invite = await request(app)
      .post(`/api/v1/organizations/${alice.orgPublicId}/members/invites`)
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ email: bobEmail, role: 'engineer' });
    expect(invite.status).toBe(201);
    const token = invite.body.invite.token;
    expect(token).toBeTruthy();

    // Bob (not registered yet) accepts the invite.
    const accept = await request(app)
      .post('/api/v1/auth/accept-invite')
      .send({ token, password: PASSWORD, fullName: 'Bob' });
    expect(accept.status).toBe(200);
    expect(accept.body.organizationId).toBe(alice.orgPublicId);
    expect(accept.body.role).toBe('engineer');

    // Bob can now log in and list the org.
    const login = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: bobEmail, password: PASSWORD });
    expect(login.status).toBe(200);
    const bobToken = login.body.accessToken;

    const list = await request(app)
      .get('/api/v1/organizations')
      .set('Authorization', `Bearer ${bobToken}`);
    expect(list.body.data.map((o) => o.id)).toContain(alice.orgPublicId);
  });

  test('engineer cannot invite (403)', async () => {
    if (!available) return;
    const alice = await registerOwner(created);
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
      [alice.orgInternalId, engRow[0].id]
    );
    const res = await request(app)
      .post(`/api/v1/organizations/${alice.orgPublicId}/members/invites`)
      .set('Authorization', `Bearer ${engToken}`)
      .send({ email: uniqueEmail(), role: 'engineer' });
    expect(res.status).toBe(403);
  });

  test('cannot demote the last owner', async () => {
    if (!available) return;
    const alice = await registerOwner(created);
    const res = await request(app)
      .patch(`/api/v1/organizations/${alice.orgPublicId}/members/not_a_user_id`)
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ role: 'admin' });
    // Not_a_user_id resolves to 404 before the last-owner check — but the
    // more direct test: look up Alice's own public id and try to demote her.
    const [me] = await db.query('SELECT public_id FROM users WHERE email = ?', [alice.email]);
    const demote = await request(app)
      .patch(`/api/v1/organizations/${alice.orgPublicId}/members/${me[0].public_id}`)
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ role: 'admin' });
    expect(demote.status).toBe(400);
    expect(demote.body.error.code).toBe('LAST_OWNER');
    expect(res.status).toBe(404);
  });

  test('duplicate invite replaces the pending row (no two invites for same email)', async () => {
    if (!available) return;
    const alice = await registerOwner(created);
    const target = uniqueEmail();
    created.push(target);
    const first = await request(app)
      .post(`/api/v1/organizations/${alice.orgPublicId}/members/invites`)
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ email: target, role: 'engineer' });
    expect(first.status).toBe(201);
    const second = await request(app)
      .post(`/api/v1/organizations/${alice.orgPublicId}/members/invites`)
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ email: target, role: 'admin' });
    expect(second.status).toBe(201);
    const [rows] = await db.query(
      `SELECT COUNT(*) AS c FROM organization_members
       WHERE organization_id = ? AND invited_email = ? AND status = 'invited'`,
      [alice.orgInternalId, target]
    );
    expect(rows[0].c).toBe(1);
  });

  test('expired invite token rejected', async () => {
    if (!available) return;
    const alice = await registerOwner(created);
    const target = uniqueEmail();
    created.push(target);
    const invite = await request(app)
      .post(`/api/v1/organizations/${alice.orgPublicId}/members/invites`)
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ email: target, role: 'engineer' });
    const token = invite.body.invite.token;
    // Force the row's expiry into the past.
    await db.query(
      `UPDATE organization_members SET invite_expires_at = DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 1 HOUR)
       WHERE organization_id = ? AND invited_email = ?`,
      [alice.orgInternalId, target]
    );
    const accept = await request(app)
      .post('/api/v1/auth/accept-invite')
      .send({ token, password: PASSWORD, fullName: 'Late Bob' });
    expect(accept.status).toBe(400);
    expect(accept.body.error.code).toBe('INVITE_EXPIRED');
  });

  test('invalid / already-used token rejected', async () => {
    if (!available) return;
    const accept = await request(app)
      .post('/api/v1/auth/accept-invite')
      .send({ token: 'nonsense-does-not-exist', password: PASSWORD, fullName: 'X' });
    expect(accept.status).toBe(400);
  });
});
