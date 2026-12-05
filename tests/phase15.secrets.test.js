'use strict';

const request = require('supertest');
const { createApp } = require('../apps/api/src/app');
const { db } = require('../apps/api/src/db');
const { encryptSecret, decryptSecret } = require('../apps/api/src/utils/secretsCrypto');
const { substituteSecrets, substituteHeaders } = require('../apps/api/src/utils/templating');

async function databaseAvailable() {
  try {
    await db.query('SELECT 1');
    return true;
  } catch (_error) {
    return false;
  }
}

const app = createApp();
const uniqueEmail = () => `sec_${Date.now()}_${Math.floor(Math.random() * 1e6)}@pulseguard.test`;
const PASSWORD = 'Password123';

async function registerOwner(createdEmails) {
  const email = uniqueEmail();
  createdEmails.push(email);
  const reg = await request(app)
    .post('/api/v1/auth/register')
    .send({ email, password: PASSWORD, fullName: 'Sec User' });
  const token = reg.body.accessToken;
  const orgs = await request(app).get('/api/v1/organizations').set('Authorization', `Bearer ${token}`);
  return { email, token, orgPublicId: orgs.body.data[0].id };
}

// ---------------------------------------------------------------------------
describe('Phase 15 — crypto round-trip', () => {
  test('encryptSecret → decryptSecret recovers plaintext', () => {
    const plain = 'super-secret-bearer-token-ABC.123/xyz';
    const blob = encryptSecret(plain);
    expect(Buffer.isBuffer(blob)).toBe(true);
    expect(blob.length).toBeGreaterThan(plain.length);
    expect(decryptSecret(blob)).toBe(plain);
  });

  test('two encryptions of the same plaintext produce different ciphertexts (fresh IV)', () => {
    const plain = 'same-plaintext';
    const a = encryptSecret(plain);
    const b = encryptSecret(plain);
    expect(a.equals(b)).toBe(false);
    expect(decryptSecret(a)).toBe(plain);
    expect(decryptSecret(b)).toBe(plain);
  });

  test('decrypting a tampered blob throws (GCM auth tag catches it)', () => {
    const blob = encryptSecret('hello');
    // Flip a byte in the ciphertext section (after iv + authtag).
    const tampered = Buffer.from(blob);
    tampered[tampered.length - 1] ^= 0xff;
    expect(() => decryptSecret(tampered)).toThrow();
  });
});

// ---------------------------------------------------------------------------
describe('Phase 15 — template substitution', () => {
  test('substituteSecrets replaces known placeholders and leaves unknowns intact', () => {
    const out = substituteSecrets('Bearer ${{secrets.MY_KEY}} and ${{secrets.MISSING}}', {
      MY_KEY: 'shh',
    });
    expect(out).toBe('Bearer shh and ${{secrets.MISSING}}');
  });

  test('substituteSecrets handles whitespace inside placeholder', () => {
    expect(substituteSecrets('${{ secrets.K }}', { K: 'v' })).toBe('v');
  });

  test('substituteHeaders rewrites only values', () => {
    const headers = { Authorization: 'Bearer ${{secrets.TK}}', 'X-Trace': 'raw' };
    const out = substituteHeaders(headers, { TK: 'tok' });
    expect(out).toEqual({ Authorization: 'Bearer tok', 'X-Trace': 'raw' });
  });

  test('null/undefined inputs pass through', () => {
    expect(substituteSecrets(null, {})).toBeNull();
    expect(substituteSecrets(undefined, {})).toBeUndefined();
    expect(substituteHeaders(undefined, {})).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
describe('Phase 15 — secrets API', () => {
  let available = false;
  const createdEmails = [];

  beforeAll(async () => {
    available = await databaseAvailable();
    if (!available) {
      // eslint-disable-next-line no-console
      console.warn('Skipping secrets API tests: MySQL not reachable.');
    }
  });

  afterAll(async () => {
    if (available) {
      for (const email of createdEmails) {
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
    }
  });

  test('owner can create, list, update, delete; value is never returned', async () => {
    if (!available) return;
    const owner = await registerOwner(createdEmails);
    const base = `/api/v1/organizations/${owner.orgPublicId}/secrets`;
    const auth = { Authorization: `Bearer ${owner.token}` };

    const create = await request(app)
      .post(base)
      .set(auth)
      .send({ name: 'MY_BEARER', value: 'sk_test_abc123', description: 'test' });
    expect(create.status).toBe(201);
    expect(create.body.secret).toEqual(
      expect.objectContaining({ name: 'MY_BEARER', description: 'test' })
    );
    // Critical: the value is NEVER returned on any CRUD response.
    expect(create.body.secret).not.toHaveProperty('value');
    expect(create.body.secret).not.toHaveProperty('encrypted_value');

    const list = await request(app).get(base).set(auth);
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0]).not.toHaveProperty('value');

    const update = await request(app)
      .patch(`${base}/${create.body.secret.id}`)
      .set(auth)
      .send({ value: 'sk_test_xyz999' });
    expect(update.status).toBe(200);
    expect(update.body.secret).not.toHaveProperty('value');

    const del = await request(app).delete(`${base}/${create.body.secret.id}`).set(auth);
    expect(del.status).toBe(204);
  });

  test('rejects malformed names and duplicates', async () => {
    if (!available) return;
    const owner = await registerOwner(createdEmails);
    const base = `/api/v1/organizations/${owner.orgPublicId}/secrets`;
    const auth = { Authorization: `Bearer ${owner.token}` };

    const lower = await request(app).post(base).set(auth).send({ name: 'lowercase', value: 'v' });
    expect(lower.status).toBe(400);

    const starts = await request(app).post(base).set(auth).send({ name: '1_LEADS', value: 'v' });
    expect(starts.status).toBe(400);

    await request(app).post(base).set(auth).send({ name: 'GOOD_NAME', value: 'v' });
    const dup = await request(app).post(base).set(auth).send({ name: 'GOOD_NAME', value: 'v2' });
    expect(dup.status).toBe(400);
    expect(dup.body.error.code).toBe('SECRET_NAME_TAKEN');
  });

  test('is encrypted in the database (plaintext never appears)', async () => {
    if (!available) return;
    const owner = await registerOwner(createdEmails);
    const base = `/api/v1/organizations/${owner.orgPublicId}/secrets`;
    const auth = { Authorization: `Bearer ${owner.token}` };

    const uniqueValue = `uniqueplain_${Date.now()}_PlainTextSentinel`;
    await request(app).post(base).set(auth).send({ name: 'SENTINEL', value: uniqueValue });

    // Inspect the raw column. The ciphertext must NOT contain the sentinel.
    const [rows] = await db.query(
      `SELECT encrypted_value FROM secrets WHERE name = 'SENTINEL' ORDER BY id DESC LIMIT 1`
    );
    expect(rows[0]).toBeDefined();
    const blob = rows[0].encrypted_value;
    const asUtf8 = Buffer.from(blob).toString('utf8');
    expect(asUtf8).not.toContain(uniqueValue);
    // Round-trip proves the key still works.
    expect(decryptSecret(blob)).toBe(uniqueValue);
  });
});
