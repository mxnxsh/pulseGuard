'use strict';

const { db } = require('../../db');
const ApiError = require('../../utils/ApiError');
const logger = require('../../utils/logger');
const { paginated } = require('../../utils/pagination');
const { redactEmail } = require('./emailProvider');
const { configForType } = require('./channels.validation');

/**
 * Notification channels CRUD, org-scoped. Config is stored in
 * `config_encrypted` as JSON (TODO: at-rest encryption — see
 * FUTURE_SUGGESTIONS.md). The read API always runs the stored config through
 * `redactConfig` so sensitive values (recipient email, webhook URL, HMAC
 * secret) never leave the server.
 */

function toPublicChannel(row) {
  const config = normalizeConfig(row.config_encrypted);
  return {
    id: row.id_public,
    name: row.name,
    type: row.channel_type,
    enabled: !!row.enabled,
    config: redactConfig(row.channel_type, config),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeConfig(value) {
  if (value == null) return {};
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch (_error) {
    return {};
  }
}

/**
 * Redacts sensitive fields per channel type. For email the recipient is
 * partially masked; for slack and webhook the URL is shortened; HMAC secrets
 * are replaced with a fixed placeholder so the UI can tell "set vs unset".
 */
function redactConfig(type, config) {
  if (!config || typeof config !== 'object') return {};
  if (type === 'email') {
    return { to: config.to ? redactEmail(config.to) : null };
  }
  if (type === 'slack') {
    return { webhookUrl: redactUrl(config.webhookUrl) };
  }
  if (type === 'webhook') {
    return {
      url: redactUrl(config.url),
      hmacHeader: config.hmacHeader || null,
      hmacConfigured: Boolean(config.hmacSecret),
    };
  }
  return {};
}

function redactUrl(url) {
  if (!url || typeof url !== 'string') return null;
  try {
    const u = new URL(url);
    // Keep protocol + host + first path segment, redact the rest. This is
    // informative without leaking Slack webhook tokens or signing paths.
    const firstSeg = u.pathname.split('/').filter(Boolean)[0];
    const suffix = firstSeg ? `/${firstSeg}/…` : '';
    return `${u.protocol}//${u.host}${suffix}`;
  } catch (_error) {
    return 'https://…';
  }
}

async function requireChannel(organizationId, publicId) {
  const [rows] = await db.query(
    `SELECT id, id AS id_public, organization_id, name, channel_type, config_encrypted,
            enabled, created_at, updated_at
     FROM notification_channels WHERE organization_id = ? AND id = ?`,
    [organizationId, publicId]
  );
  if (rows.length === 0) {
    throw ApiError.notFound('Notification channel not found');
  }
  return rows[0];
}

async function list(organizationId, pagination) {
  const [countRows] = await db.query(
    'SELECT COUNT(*) AS total FROM notification_channels WHERE organization_id = ?',
    [organizationId]
  );
  const total = countRows[0].total;
  const [rows] = await db.query(
    `SELECT id AS id_public, name, channel_type, config_encrypted, enabled, created_at, updated_at
     FROM notification_channels
     WHERE organization_id = ?
     ORDER BY id DESC
     LIMIT ? OFFSET ?`,
    [organizationId, pagination.limit, pagination.offset]
  );
  return paginated(rows.map(toPublicChannel), pagination, total);
}

async function getById(organizationId, id) {
  const row = await requireChannel(organizationId, id);
  return toPublicChannel(row);
}

async function create(organizationId, { name, type, config, enabled }) {
  const [result] = await db.query(
    `INSERT INTO notification_channels
       (organization_id, name, channel_type, config_encrypted, enabled)
     VALUES (?, ?, ?, ?, ?)`,
    [organizationId, name, type, JSON.stringify(config), enabled ? 1 : 0]
  );
  logger.info('Notification channel created', {
    organizationId,
    channelId: result.insertId,
    type,
  });
  return getById(organizationId, result.insertId);
}

async function update(organizationId, id, { name, type, config, enabled }) {
  const existing = await requireChannel(organizationId, id);

  // If a new config is provided, revalidate against the effective type
  // (either the explicit `type` on update, or the stored type). Validation at
  // the controller layer only ran when the caller passed `type` + `config`.
  let nextConfig = null;
  if (config !== undefined) {
    const effectiveType = type || existing.channel_type;
    const schema = configForType(effectiveType);
    if (!schema) throw ApiError.badRequest('Unknown channel type');
    const result = schema.safeParse(config);
    if (!result.success) {
      throw ApiError.badRequest('Invalid channel config', {
        code: 'VALIDATION_ERROR',
        details: result.error.issues,
      });
    }
    nextConfig = result.data;
  }

  await db.query(
    `UPDATE notification_channels
     SET name = COALESCE(?, name),
         channel_type = COALESCE(?, channel_type),
         config_encrypted = COALESCE(?, config_encrypted),
         enabled = COALESCE(?, enabled)
     WHERE id = ?`,
    [
      name ?? null,
      type ?? null,
      nextConfig ? JSON.stringify(nextConfig) : null,
      typeof enabled === 'boolean' ? (enabled ? 1 : 0) : null,
      existing.id,
    ]
  );
  return getById(organizationId, existing.id);
}

async function remove(organizationId, id) {
  const existing = await requireChannel(organizationId, id);
  await db.query('DELETE FROM notification_channels WHERE id = ?', [existing.id]);
  logger.info('Notification channel deleted', { organizationId, channelId: existing.id });
}

module.exports = { list, getById, create, update, remove };
