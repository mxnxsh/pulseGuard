'use strict';

const crypto = require('node:crypto');

/**
 * ScriptApi — the set of helpers exposed inside the sandbox.
 *
 * This module runs in the sandbox WORKER process, not in the API. It builds a
 * plain-object API that is cloned (via structuredClone/transfer) into the
 * script's execution context. Keep the surface minimal: every exposed function
 * is a potential attack surface.
 *
 * Security notes:
 *   - `secrets.get(name)` returns the plaintext when the caller knows the
 *     name; it never lists. The worker receives a resolved secrets map from
 *     the parent so the sandbox never touches the DB directly.
 *   - Values returned from `secrets.get` are tracked by the sandbox parent
 *     (see scriptRunner) so the main worker can taint-check them before using
 *     them in a subsequent step's outbound URL.
 *   - All crypto helpers use Node's native `crypto` module. Nothing async
 *     happens inside the user script — every helper is synchronous and
 *     bounded.
 */

function buildApi({ vars, secrets, flowRunId }) {
  const apiLog = [];
  const taintedSecrets = new Set(); // names that were accessed via secrets.get

  /** vars — cross-step variable bag (mutable). */
  const varsApi = {
    get(name) {
      return has(vars, name) ? vars[name] : undefined;
    },
    set(name, value) {
      requireValidName(name, 'vars.set');
      vars[name] = normalizeJsonValue(value);
    },
    has(name) {
      return has(vars, name);
    },
    // No enumerate — callers must know names.
  };

  /** secrets — read-only lookup by exact name. */
  const secretsApi = {
    get(name) {
      requireValidSecretName(name);
      if (!has(secrets, name)) {
        throw new Error(`secrets.get: unknown secret "${name}"`);
      }
      taintedSecrets.add(name);
      return secrets[name];
    },
    // No list / no enumerate — only accessible by known name.
  };

  /** crypto — HMAC + hash + JWS/JWE signing/encryption. */
  const cryptoApi = {
    hmacSha256(key, data) {
      return crypto.createHmac('sha256', requireBuf(key)).update(requireBuf(data)).digest('hex');
    },
    hmacSha512(key, data) {
      return crypto.createHmac('sha512', requireBuf(key)).update(requireBuf(data)).digest('hex');
    },
    sha256(data) {
      return crypto.createHash('sha256').update(requireBuf(data)).digest('hex');
    },
    sha512(data) {
      return crypto.createHash('sha512').update(requireBuf(data)).digest('hex');
    },
    base64Encode(data) {
      return Buffer.from(requireBuf(data)).toString('base64');
    },
    base64UrlEncode(data) {
      return base64Url(Buffer.from(requireBuf(data)));
    },
    base64Decode(s) {
      return Buffer.from(String(s), 'base64').toString('utf8');
    },
    randomBytes(n) {
      const count = clampInt(n, 1, 128);
      return crypto.randomBytes(count).toString('hex');
    },
    jws: {
      /**
       * Sign a payload as a compact JWS. `alg` ∈ HS256/HS384/HS512 (key is
       * a shared secret), RS256/RS384/RS512 (key is a PEM private key), or
       * ES256 (EC P-256 PEM private key). Returns `header.payload.signature`.
       */
      sign(payload, { alg, key, kid, typ }) {
        if (!alg || !key) throw new Error('jws.sign: alg and key are required');
        const header = { alg, typ: typ || 'JWT' };
        if (kid) header.kid = String(kid);
        const payloadStr = typeof payload === 'string' ? payload : JSON.stringify(payload);
        const headerB64 = base64Url(Buffer.from(JSON.stringify(header)));
        const payloadB64 = base64Url(Buffer.from(payloadStr));
        const signingInput = `${headerB64}.${payloadB64}`;
        const sig = jwsSignature(alg, signingInput, key);
        return `${signingInput}.${sig}`;
      },
    },
    jwe: {
      /**
       * Encrypt a payload as a compact JWE. Supported:
       *   - alg: RSA-OAEP (SHA-1) or RSA-OAEP-256 (SHA-256)
       *   - enc: A256GCM
       * `key` is a PEM-formatted RSA public key string.
       *
       * Returns a 5-part compact JWE: `header.enckey.iv.ciphertext.authtag`.
       * This covers the most common fintech request-encryption pattern.
       */
      encrypt(payload, { alg, enc, publicKey, kid }) {
        if (alg !== 'RSA-OAEP' && alg !== 'RSA-OAEP-256') {
          throw new Error(`jwe.encrypt: unsupported alg "${alg}"`);
        }
        if (enc !== 'A256GCM') {
          throw new Error(`jwe.encrypt: unsupported enc "${enc}"`);
        }
        if (!publicKey || typeof publicKey !== 'string') {
          throw new Error('jwe.encrypt: publicKey required');
        }
        const header = { alg, enc };
        if (kid) header.kid = String(kid);
        const headerB64 = base64Url(Buffer.from(JSON.stringify(header)));
        const plain = typeof payload === 'string' ? Buffer.from(payload) : Buffer.from(JSON.stringify(payload));

        // 1. Generate a fresh 256-bit CEK (content encryption key).
        const cek = crypto.randomBytes(32);
        // 2. Wrap it with RSA-OAEP under the recipient public key.
        const oaepHash = alg === 'RSA-OAEP-256' ? 'sha256' : 'sha1';
        const encKey = crypto.publicEncrypt(
          {
            key: publicKey,
            padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
            oaepHash,
          },
          cek
        );
        // 3. Encrypt payload with AES-256-GCM, using headerB64 as AAD per RFC 7516 §5.1 step 14.
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv('aes-256-gcm', cek, iv);
        cipher.setAAD(Buffer.from(headerB64, 'ascii'));
        const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
        const tag = cipher.getAuthTag();

        return [
          headerB64,
          base64Url(encKey),
          base64Url(iv),
          base64Url(ct),
          base64Url(tag),
        ].join('.');
      },
    },
  };

  /** uid — ids used in idempotency keys etc. Monotonic-ish ULID good enough. */
  const uidApi = {
    ulid() {
      return generateUlid();
    },
    uuid() {
      return crypto.randomUUID();
    },
    /**
     * Returns a stable idempotency key scoped to this flow run. Multiple
     * calls in the same run return the same key, so retrying a step
     * doesn't double-execute on the server side.
     */
    idempotencyKey(name) {
      const label = requireValidName(name || 'default', 'idempotencyKey');
      return `${flowRunId}:${label}`;
    },
  };

  /** time — clock + ISO helpers. */
  const timeApi = {
    now() {
      return Date.now();
    },
    iso() {
      return new Date().toISOString();
    },
    epochSeconds() {
      return Math.floor(Date.now() / 1000);
    },
  };

  /** console-like logger; captured and returned to the main worker. */
  const consoleApi = {
    log(...args) {
      apiLog.push({ level: 'info', message: safeStringify(args) });
    },
    warn(...args) {
      apiLog.push({ level: 'warn', message: safeStringify(args) });
    },
    error(...args) {
      apiLog.push({ level: 'error', message: safeStringify(args) });
    },
  };

  return {
    api: {
      vars: varsApi,
      secrets: secretsApi,
      crypto: cryptoApi,
      uid: uidApi,
      time: timeApi,
      console: consoleApi,
    },
    // Side channels — not exposed into the script; read by the parent to
    // persist log output and compute taint.
    getLog: () => apiLog.slice(),
    getTaintedSecrets: () => Array.from(taintedSecrets),
  };
}

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

function has(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj || {}, key);
}

function requireBuf(v) {
  if (v == null) throw new Error('crypto: argument required');
  if (Buffer.isBuffer(v)) return v;
  if (typeof v === 'string') return Buffer.from(v);
  throw new Error('crypto: argument must be a string or Buffer');
}

function clampInt(v, min, max) {
  const n = typeof v === 'number' ? Math.floor(v) : min;
  if (!Number.isFinite(n)) return min;
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

function base64Url(buf) {
  return buf.toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function jwsSignature(alg, signingInput, key) {
  if (alg.startsWith('HS')) {
    const hashBits = alg.slice(2);
    const hash = `sha${hashBits}`;
    return base64Url(crypto.createHmac(hash, requireBuf(key)).update(signingInput).digest());
  }
  if (alg.startsWith('RS')) {
    const hash = `SHA${alg.slice(2)}`;
    const sig = crypto.createSign(hash).update(signingInput).sign(key);
    return base64Url(sig);
  }
  if (alg === 'ES256') {
    const sigDer = crypto.createSign('SHA256').update(signingInput).sign({ key, dsaEncoding: 'ieee-p1363' });
    return base64Url(sigDer);
  }
  throw new Error(`jws.sign: unsupported alg "${alg}"`);
}

function requireValidName(name, label) {
  if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || name.length > 64) {
    throw new Error(`${label}: name must match /^[A-Za-z_][A-Za-z0-9_]*$/ (<= 64 chars)`);
  }
  return name;
}

function requireValidSecretName(name) {
  if (typeof name !== 'string' || !/^[A-Z][A-Z0-9_]{0,63}$/.test(name)) {
    throw new Error('secrets.get: name must match /^[A-Z][A-Z0-9_]{0,63}$/');
  }
}

function normalizeJsonValue(v) {
  // Round-trip through JSON to strip functions, cycles, and unserializable
  // values. Keeps vars safely cloneable across workers.
  try {
    return JSON.parse(JSON.stringify(v));
  } catch (_error) {
    throw new Error('vars.set: value must be JSON-serializable');
  }
}

function safeStringify(args) {
  return args
    .map((a) => {
      if (typeof a === 'string') return a;
      try {
        return JSON.stringify(a);
      } catch (_error) {
        return String(a);
      }
    })
    .join(' ');
}

// Compact ULID without a runtime dependency. Monotonic ordering not required
// here — this ID is only used as the labelled portion of an idempotency key.
const ULID_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
function generateUlid() {
  const time = Date.now();
  let timeStr = '';
  let t = time;
  for (let i = 9; i >= 0; i -= 1) {
    timeStr = ULID_ALPHABET[t % 32] + timeStr;
    t = Math.floor(t / 32);
  }
  const rand = crypto.randomBytes(10);
  let randStr = '';
  for (let i = 0; i < 16; i += 1) {
    // 16 base-32 chars = 80 bits, picked from 10 random bytes.
    const byte = rand[Math.floor(i * 10 / 16)] ?? 0;
    randStr += ULID_ALPHABET[(byte >> ((i % 2) * 5)) & 31];
  }
  return timeStr + randStr;
}

module.exports = { buildApi };
