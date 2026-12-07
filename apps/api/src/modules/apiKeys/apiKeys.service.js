'use strict';

const crypto = require('node:crypto');
const { db } = require('../../db');
const ApiError = require('../../utils/ApiError');
const logger = require('../../utils/logger');
const { generatePublicId } = require('../../utils/ids');
const { paginated } = require('../../utils/pagination');

/**
 * API keys.
 *
 * On creation we generate a 32-byte opaque token and return it ONCE. Only the
 * SHA-256 hash is persisted; losing the token means revoking + reissuing.
 *
 * Format of the issued value: `pg_<prefix>_<token>` where `prefix` is the
 * first 8 chars of the token (stored separately in `key_prefix`) so the
 * authenticate middleware can look up candidates by prefix cheaply without
 * scanning the whole table.
 *
 * Authentication uses the full raw token — we hash it on receipt and look up
 * the row by `key_hash`. The prefix is only a human-readable breadcrumb for
 * the API-keys list page; it is NOT a security boundary (don't rely on it
 * for anything other than display).
 */

const KEY_PREFIX = 'pg_';

function toPublicApiKey(row) {
  return {
    id: row.public_id,
    name: row.name,
    keyPrefix: row.key_prefix,
    scopes: parseJson(row.scopes) || [],
    lastUsedAt: row.last_used_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    createdAt: row.created_at,
  };
}

function parseJson(v) {
  if (v == null) return null;
  if (typeof v === 'object') return v;
  try {
    return JSON.parse(v);
  } catch (_e) {
    return null;
  }
}

async function list(organizationId, pagination) {
  const [countRows] = await db.query(
    'SELECT COUNT(*) AS total FROM api_keys WHERE organization_id = ? AND revoked_at IS NULL',
    [organizationId]
  );
  const total = countRows[0].total;
  const [rows] = await db.query(
    `SELECT public_id, name, key_prefix, scopes, last_used_at, expires_at,
            revoked_at, created_at
     FROM api_keys
     WHERE organization_id = ? AND revoked_at IS NULL
     ORDER BY id DESC
     LIMIT ? OFFSET ?`,
    [organizationId, pagination.limit, pagination.offset]
  );
  return paginated(rows.map(toPublicApiKey), pagination, total);
}

async function create(organizationId, creatorUserId, { name, scopes, expiresAt }) {
  // Issued token: `pg_<raw>` — single segment, no embedded separator (base64url
  // itself contains `_`, so an in-token delimiter would be ambiguous). The
  // `key_prefix` column stores the first 8 chars of the raw segment for
  // readable display in the UI; it is NOT used during authentication.
  const raw = crypto.randomBytes(32).toString('base64')
    .replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  const prefix = raw.slice(0, 8);
  const hash = crypto.createHash('sha256').update(raw).digest('hex');
  const publicId = generatePublicId();

  const [result] = await db.query(
    `INSERT INTO api_keys
       (public_id, organization_id, name, key_prefix, key_hash, scopes,
        expires_at, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      publicId,
      organizationId,
      name,
      prefix,
      hash,
      JSON.stringify(scopes),
      expiresAt ? mysqlDatetime(expiresAt) : null,
      creatorUserId || null,
    ]
  );

  logger.info('API key created', {
    organizationId,
    apiKeyId: result.insertId,
    name,
    scopes,
  });

  // Return the raw token exactly once; subsequent reads only see metadata.
  return {
    ...toPublicApiKey({
      public_id: publicId,
      name,
      key_prefix: prefix,
      scopes: JSON.stringify(scopes),
      last_used_at: null,
      expires_at: expiresAt ? mysqlDatetime(expiresAt) : null,
      revoked_at: null,
      created_at: new Date(),
    }),
    token: `${KEY_PREFIX}${raw}`,
  };
}

async function revoke(organizationId, publicId) {
  const [rows] = await db.query(
    'SELECT id FROM api_keys WHERE organization_id = ? AND public_id = ? AND revoked_at IS NULL',
    [organizationId, publicId]
  );
  if (rows.length === 0) throw ApiError.notFound('API key not found');
  await db.query('UPDATE api_keys SET revoked_at = UTC_TIMESTAMP(3) WHERE id = ?', [rows[0].id]);
}

/**
 * Looks up a valid API key by the raw token presented on a request. Returns
 * `{ apiKey: { id, organizationId, scopes } }` or null. Invalid tokens,
 * unknown hashes, revoked rows, and expired keys all return null — the
 * middleware should 401 without differentiating.
 */
async function resolveApiKey(rawToken) {
  if (typeof rawToken !== 'string' || !rawToken.startsWith(KEY_PREFIX)) return null;
  // Strip the "pg_" prefix to recover the raw secret portion. The entire
  // remainder is the base64url-encoded token the user generated — no further
  // parsing (the `key_prefix` column is a display-only breadcrumb).
  const raw = rawToken.slice(KEY_PREFIX.length);
  if (!raw || raw.length < 32) return null;

  const hash = crypto.createHash('sha256').update(raw).digest('hex');
  const [rows] = await db.query(
    `SELECT ak.id, ak.organization_id, ak.scopes, ak.expires_at, ak.revoked_at,
            o.status AS org_status
     FROM api_keys ak
     JOIN organizations o ON o.id = ak.organization_id
     WHERE ak.key_hash = ?`,
    [hash]
  );
  const row = rows[0];
  if (!row) return null;
  if (row.revoked_at) return null;
  if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) return null;
  if (row.org_status === 'deleted') return null;

  // Fire-and-forget last_used_at update. Not awaited to keep request latency low.
  db.query('UPDATE api_keys SET last_used_at = UTC_TIMESTAMP(3) WHERE id = ?', [row.id]).catch(() => {});

  return {
    apiKey: {
      id: row.id,
      organizationId: row.organization_id,
      scopes: parseJson(row.scopes) || [],
    },
  };
}

function mysqlDatetime(value) {
  const d = value instanceof Date ? value : new Date(value);
  return d.toISOString().slice(0, 23).replace('T', ' ');
}

module.exports = { list, create, revoke, resolveApiKey };
