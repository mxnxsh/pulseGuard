'use strict';

const { db } = require('../../db');
const ApiError = require('../../utils/ApiError');
const logger = require('../../utils/logger');
const { paginated } = require('../../utils/pagination');
const { encryptSecret, decryptSecret } = require('../../utils/secretsCrypto');

/**
 * Secrets module.
 *
 * Values are encrypted at rest with AES-256-GCM. The CRUD endpoints never
 * return decrypted values — only names + metadata. Decryption happens
 * exclusively inside the worker process, inline when a check fires. This
 * means even an API-only compromise can't exfiltrate plaintext secrets
 * without also reaching Redis + DB + knowing the master key.
 */

function toPublicSecret(row) {
  return {
    id: row.id,
    name: row.name,
    description: row.description || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function requireSecret(organizationId, secretId) {
  const [rows] = await db.query(
    `SELECT id, organization_id, name, description, created_at, updated_at
     FROM secrets WHERE organization_id = ? AND id = ?`,
    [organizationId, secretId]
  );
  if (rows.length === 0) throw ApiError.notFound('Secret not found');
  return rows[0];
}

async function list(organizationId, pagination) {
  const [countRows] = await db.query(
    'SELECT COUNT(*) AS total FROM secrets WHERE organization_id = ?',
    [organizationId]
  );
  const [rows] = await db.query(
    `SELECT id, name, description, created_at, updated_at
     FROM secrets WHERE organization_id = ?
     ORDER BY name
     LIMIT ? OFFSET ?`,
    [organizationId, pagination.limit, pagination.offset]
  );
  return paginated(rows.map(toPublicSecret), pagination, countRows[0].total);
}

async function getById(organizationId, secretId) {
  const row = await requireSecret(organizationId, secretId);
  return toPublicSecret(row);
}

async function create(organizationId, userId, { name, value, description }) {
  const encrypted = encryptSecret(value);
  try {
    const [result] = await db.query(
      `INSERT INTO secrets (organization_id, name, encrypted_value, description, created_by)
       VALUES (?, ?, ?, ?, ?)`,
      [organizationId, name, encrypted, description || null, userId || null]
    );
    logger.info('Secret created', { organizationId, secretId: result.insertId, name });
    return getById(organizationId, result.insertId);
  } catch (error) {
    if (error && error.code === 'ER_DUP_ENTRY') {
      throw ApiError.badRequest('A secret with this name already exists', {
        code: 'SECRET_NAME_TAKEN',
      });
    }
    throw error;
  }
}

async function update(organizationId, secretId, { value, description }) {
  const existing = await requireSecret(organizationId, secretId);
  const sets = [];
  const params = [];
  if (value !== undefined) {
    sets.push('encrypted_value = ?');
    params.push(encryptSecret(value));
  }
  if (description !== undefined) {
    sets.push('description = ?');
    params.push(description || null);
  }
  if (sets.length === 0) return toPublicSecret(existing);
  params.push(existing.id);
  await db.query(`UPDATE secrets SET ${sets.join(', ')} WHERE id = ?`, params);
  logger.info('Secret updated', { organizationId, secretId: existing.id });
  return getById(organizationId, existing.id);
}

async function remove(organizationId, secretId) {
  const existing = await requireSecret(organizationId, secretId);
  await db.query('DELETE FROM secrets WHERE id = ?', [existing.id]);
  logger.info('Secret deleted', { organizationId, secretId: existing.id });
}

/**
 * Loads an org's secrets into a name→plaintext map. Intended for the worker
 * only — do NOT call from an API route handler. Returns an empty object when
 * the org has no secrets.
 * @param {number} organizationId
 * @returns {Promise<Record<string, string>>}
 */
async function loadOrgSecretsPlain(organizationId) {
  const [rows] = await db.query(
    'SELECT name, encrypted_value FROM secrets WHERE organization_id = ?',
    [organizationId]
  );
  const out = {};
  for (const row of rows) {
    try {
      out[row.name] = decryptSecret(row.encrypted_value);
    } catch (error) {
      // Corrupt or wrong-key secrets must not crash the checker — log + skip.
      logger.error('Failed to decrypt secret', {
        organizationId,
        name: row.name,
        message: error.message,
      });
    }
  }
  return out;
}

module.exports = { list, getById, create, update, remove, loadOrgSecretsPlain };
