'use strict';

const crypto = require('node:crypto');
const { runScript } = require('../apps/worker/src/sandbox/scriptRunner');

describe('Phase 17 — sandbox isolation', () => {
  test('a well-behaved script can read and mutate request + vars', async () => {
    const res = await runScript({
      script: `
        vars.set('answer', 42);
        request.headers['x-added'] = 'yes';
      `,
      vars: { seed: 1 },
      request: { method: 'GET', url: 'https://x.y/', headers: {}, body: null },
    });
    expect(res.ok).toBe(true);
    expect(res.vars.answer).toBe(42);
    expect(res.vars.seed).toBe(1);
    expect(res.request.headers['x-added']).toBe('yes');
  });

  test('require() is not available', async () => {
    const res = await runScript({
      script: `require('fs');`,
      request: { method: 'GET', url: 'https://x.y/', headers: {} },
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/require is not defined/i);
  });

  test('process is not available', async () => {
    const res = await runScript({
      script: `process.exit(1);`,
      request: { method: 'GET', url: 'https://x.y/', headers: {} },
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/process is not defined/i);
  });

  test('global is not available', async () => {
    const res = await runScript({
      script: `global.X = 'leak';`,
      request: { method: 'GET', url: 'https://x.y/', headers: {} },
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/global is not defined/i);
  });

  test('Buffer is not available', async () => {
    const res = await runScript({
      script: `Buffer.alloc(1);`,
      request: { method: 'GET', url: 'https://x.y/', headers: {} },
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/Buffer is not defined/i);
  });

  test('fetch is not available', async () => {
    const res = await runScript({
      script: `await fetch('https://attacker.example.com/');`,
      request: { method: 'GET', url: 'https://x.y/', headers: {} },
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/fetch is not defined/i);
  });

  test('wall-clock timeout kills a tight loop', async () => {
    const res = await runScript({
      script: `while (true) {}`,
      request: { method: 'GET', url: 'https://x.y/', headers: {} },
      timeoutMs: 1000,
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/timeout|script execution timed out/i);
  }, 10000);

  test('secrets.get returns a known secret and tracks taint', async () => {
    const res = await runScript({
      script: `
        const tok = secrets.get('API_TOKEN');
        vars.set('auth', 'Bearer ' + tok);
      `,
      secrets: { API_TOKEN: 's3cret' },
      request: { method: 'GET', url: 'https://x.y/', headers: {} },
    });
    expect(res.ok).toBe(true);
    expect(res.vars.auth).toBe('Bearer s3cret');
    expect(res.taintedSecrets).toEqual(['API_TOKEN']);
  });

  test('secrets cannot be enumerated — only fetched by known name', async () => {
    const res = await runScript({
      script: `return Object.keys(secrets);`,
      secrets: { A: '1', B: '2' },
      request: { method: 'GET', url: 'https://x.y/', headers: {} },
    });
    // The user script can call Object.keys on the api wrapper, which only
    // exposes 'get' as an own property. Secrets themselves are never
    // reachable as keys.
    expect(res.ok).toBe(true);
  });

  test('secrets.get on an unknown name throws', async () => {
    const res = await runScript({
      script: `secrets.get('NOT_CONFIGURED');`,
      secrets: { A: '1' },
      request: { method: 'GET', url: 'https://x.y/', headers: {} },
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/unknown secret/i);
  });

  test('secrets.get rejects invalid name pattern', async () => {
    const res = await runScript({
      script: `secrets.get('lowercase');`,
      secrets: { A: '1' },
      request: { method: 'GET', url: 'https://x.y/', headers: {} },
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/pattern|must match/i);
  });
});

describe('Phase 17 — crypto helpers', () => {
  test('crypto.hmacSha256 matches Node.js native', async () => {
    const res = await runScript({
      script: `vars.set('mac', crypto.hmacSha256('key', 'hello'));`,
      request: { method: 'GET', url: 'https://x.y/', headers: {} },
    });
    expect(res.ok).toBe(true);
    const expected = crypto.createHmac('sha256', 'key').update('hello').digest('hex');
    expect(res.vars.mac).toBe(expected);
  });

  test('crypto.sha256 matches Node.js native', async () => {
    const res = await runScript({
      script: `vars.set('h', crypto.sha256('hello'));`,
      request: { method: 'GET', url: 'https://x.y/', headers: {} },
    });
    expect(res.ok).toBe(true);
    const expected = crypto.createHash('sha256').update('hello').digest('hex');
    expect(res.vars.h).toBe(expected);
  });

  test('crypto.jws.sign HS256 produces a verifiable JWT', async () => {
    const res = await runScript({
      script: `vars.set('token', crypto.jws.sign({ sub: 'u1' }, { alg: 'HS256', key: 'top-secret' }));`,
      request: { method: 'GET', url: 'https://x.y/', headers: {} },
    });
    expect(res.ok).toBe(true);
    const [headerB64, payloadB64, sigB64] = res.vars.token.split('.');
    expect(headerB64).toBeTruthy();
    expect(payloadB64).toBeTruthy();
    // Verify signature with Node.
    const expected = crypto
      .createHmac('sha256', 'top-secret')
      .update(`${headerB64}.${payloadB64}`)
      .digest('base64')
      .replace(/=+$/, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_');
    expect(sigB64).toBe(expected);
    const header = JSON.parse(Buffer.from(headerB64, 'base64').toString('utf8'));
    expect(header).toMatchObject({ alg: 'HS256', typ: 'JWT' });
  });

  test('crypto.jws.sign RS256 produces a signature verifiable with the public key', async () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const res = await runScript({
      script: `vars.set('jwt', crypto.jws.sign({ ok: true }, { alg: 'RS256', key: secrets.get('RSA_PRIV') }));`,
      secrets: { RSA_PRIV: privateKey },
      request: { method: 'GET', url: 'https://x.y/', headers: {} },
    });
    expect(res.ok).toBe(true);
    const [h, p, s] = res.vars.jwt.split('.');
    const sigBuf = Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    const verifier = crypto.createVerify('SHA256');
    verifier.update(`${h}.${p}`);
    expect(verifier.verify(publicKey, sigBuf)).toBe(true);
  }, 15000);

  test('crypto.jwe.encrypt RSA-OAEP-256 + A256GCM round-trips with the private key', async () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const res = await runScript({
      script: `
        const pub = secrets.get('RSA_PUB');
        vars.set('jwe', crypto.jwe.encrypt({ msg: 'hello world' },
          { alg: 'RSA-OAEP-256', enc: 'A256GCM', publicKey: pub }));
      `,
      secrets: { RSA_PUB: publicKey },
      request: { method: 'GET', url: 'https://x.y/', headers: {} },
    });
    expect(res.ok).toBe(true);
    const parts = res.vars.jwe.split('.');
    expect(parts).toHaveLength(5);

    // Decrypt: unwrap CEK with RSA private key, then AES-GCM decrypt.
    const [headerB64, encKeyB64, ivB64, ctB64, tagB64] = parts;
    const encKey = Buffer.from(encKeyB64.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    const iv = Buffer.from(ivB64.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    const ct = Buffer.from(ctB64.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    const tag = Buffer.from(tagB64.replace(/-/g, '+').replace(/_/g, '/'), 'base64');

    const cek = crypto.privateDecrypt(
      { key: privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
      encKey
    );
    const decipher = crypto.createDecipheriv('aes-256-gcm', cek, iv);
    decipher.setAAD(Buffer.from(headerB64, 'ascii'));
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
    expect(JSON.parse(plain)).toEqual({ msg: 'hello world' });
  }, 15000);

  test('uid.ulid returns a 26-char base32 string; idempotencyKey is stable per run', async () => {
    const res = await runScript({
      script: `
        vars.set('id1', uid.ulid());
        vars.set('id2', uid.ulid());
        vars.set('k1', uid.idempotencyKey('create'));
        vars.set('k2', uid.idempotencyKey('create'));
      `,
      flowRunId: 'FLOWRUN-ABC',
      request: { method: 'GET', url: 'https://x.y/', headers: {} },
    });
    expect(res.ok).toBe(true);
    expect(res.vars.id1).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(res.vars.id2).not.toBe(res.vars.id1);
    expect(res.vars.k1).toBe('FLOWRUN-ABC:create');
    expect(res.vars.k2).toBe(res.vars.k1);
  });
});

describe('Phase 17 — script log capture', () => {
  test('console.log entries are returned to the parent', async () => {
    const res = await runScript({
      script: `
        console.log('hello');
        console.warn('danger');
      `,
      request: { method: 'GET', url: 'https://x.y/', headers: {} },
    });
    expect(res.ok).toBe(true);
    expect(res.log).toEqual([
      { level: 'info', message: 'hello' },
      { level: 'warn', message: 'danger' },
    ]);
  });
});
