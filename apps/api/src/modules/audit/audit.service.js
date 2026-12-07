'use strict';

const { db } = require('../../db');
const logger = require('../../utils/logger');
const { paginated } = require('../../utils/pagination');

/**
 * Audit logging.
 *
 * `audit_logs` captures every state-changing action against an organization's
 * resources (members, monitors, flows, secrets, channels, maintenance windows,
 * and auth events). The table is cascade-deleted with the org, and the actor
 * foreign key is `ON DELETE SET NULL` so audit history survives user removal.
 *
 * Writes are fire-and-forget from the caller's perspective: a failed audit
 * insert is logged but does NOT bubble back to the user — missing a log row
 * must not break the primary action. The caller usually invokes `record`
 * AFTER the primary write commits, so an audit insert failure can't corrupt
 * the user-visible operation.
 *
 * `metadata` is a free-form JSON column; by convention, state-changing records
 * include `{ before, after }` with just the changed fields. Secrets, password
 * hashes, and raw API keys must never appear in metadata.
 */

/**
 * Records a single audit event.
 *
 * @param {object} params
 * @param {number|null} params.organizationId  Org being mutated.
 * @param {number|null} params.actorUserId    User performing the action (null for system).
 * @param {string}      params.action         Verb + object, e.g. 'monitor.create'.
 * @param {string}      params.resourceType   'monitor' | 'flow' | 'secret' | …
 * @param {string|null} params.resourceId     Public id of the resource (for cross-referencing).
 * @param {object}      [params.metadata]     Free-form JSON (before/after, extra context).
 * @param {object}      [params.req]          Optional request to lift IP + User-Agent from.
 */
async function record({ organizationId, actorUserId, action, resourceType, resourceId, metadata, req }) {
  try {
    if (!organizationId || !action || !resourceType) {
      // Defensive: callers should always supply these. Skip the write instead
      // of inserting a malformed row.
      return;
    }
    const { ipBuf, userAgent } = extractRequestContext(req);
    await db.query(
      `INSERT INTO audit_logs
         (organization_id, actor_user_id, action, resource_type, resource_id,
          ip_address, user_agent, metadata)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        organizationId,
        actorUserId || null,
        action,
        resourceType,
        resourceId || null,
        ipBuf,
        userAgent,
        metadata ? JSON.stringify(metadata) : null,
      ]
    );
  } catch (error) {
    logger.warn('Audit write failed', {
      message: error.message,
      action,
      resourceType,
      resourceId,
    });
  }
}

/**
 * Extracts a packed IPv4/IPv6 buffer + a truncated User-Agent from an Express
 * request. Returns `{ ipBuf: null, userAgent: null }` when req is absent.
 */
function extractRequestContext(req) {
  if (!req) return { ipBuf: null, userAgent: null };
  const ip = normalizeClientIp(req.ip);
  const ua = (req.get?.('user-agent') || '').slice(0, 512) || null;
  return { ipBuf: ipToBuffer(ip), userAgent: ua };
}

function normalizeClientIp(ip) {
  if (!ip || typeof ip !== 'string') return null;
  // Strip IPv6 mapped form (::ffff:a.b.c.d → a.b.c.d) to make auditing readable.
  const mapped = ip.match(/^::ffff:(.+)$/i);
  return mapped ? mapped[1] : ip;
}

function ipToBuffer(ip) {
  if (!ip) return null;
  // Use node's net.isIP to branch IPv4 (4 bytes) vs IPv6 (16 bytes).
  // eslint-disable-next-line global-require
  const { isIP } = require('node:net');
  const v = isIP(ip);
  if (v === 4) {
    const parts = ip.split('.').map((p) => parseInt(p, 10) & 0xff);
    if (parts.length === 4 && parts.every((p) => Number.isFinite(p))) {
      return Buffer.from(parts);
    }
  }
  if (v === 6) {
    // Expand to 16 bytes.
    try {
      const buf = Buffer.alloc(16);
      const parts = expandIpv6(ip);
      for (let i = 0; i < 8; i += 1) {
        buf.writeUInt16BE(parts[i], i * 2);
      }
      return buf;
    } catch (_e) {
      return null;
    }
  }
  return null;
}

function expandIpv6(ip) {
  // Handle "::" shorthand.
  const [head, tail] = ip.split('::');
  const headParts = head ? head.split(':') : [];
  const tailParts = tail ? tail.split(':') : [];
  const missing = 8 - headParts.length - tailParts.length;
  const full = [
    ...headParts,
    ...Array(missing).fill('0'),
    ...tailParts,
  ].map((p) => parseInt(p, 16) & 0xffff);
  if (full.length !== 8) throw new Error('bad ipv6');
  return full;
}

/**
 * Lists audit log entries for an org, newest first. Admin-only in the route.
 *
 * Filters:
 *   - actorUserId   (number, internal user id)
 *   - resourceType  (string)
 *   - action        (string, exact match; wildcards not supported)
 *   - since         (ISO timestamp — created_at >= since)
 */
async function listInOrg(organizationId, pagination, filters = {}) {
  const where = ['a.organization_id = ?'];
  const params = [organizationId];
  if (filters.actorUserId) {
    where.push('a.actor_user_id = ?');
    params.push(filters.actorUserId);
  }
  if (filters.resourceType) {
    where.push('a.resource_type = ?');
    params.push(filters.resourceType);
  }
  if (filters.action) {
    where.push('a.action = ?');
    params.push(filters.action);
  }
  if (filters.since) {
    where.push('a.created_at >= ?');
    params.push(mysqlDatetime(filters.since));
  }
  const whereSql = where.join(' AND ');

  const [countRows] = await db.query(
    `SELECT COUNT(*) AS total FROM audit_logs a WHERE ${whereSql}`,
    params
  );
  const total = countRows[0].total;

  const [rows] = await db.query(
    `SELECT a.id, a.actor_user_id, a.action, a.resource_type, a.resource_id,
            a.ip_address, a.user_agent, a.metadata, a.created_at,
            u.public_id AS actor_public_id, u.email AS actor_email
     FROM audit_logs a
     LEFT JOIN users u ON u.id = a.actor_user_id
     WHERE ${whereSql}
     ORDER BY a.id DESC
     LIMIT ? OFFSET ?`,
    [...params, pagination.limit, pagination.offset]
  );

  return paginated(
    rows.map((r) => ({
      id: String(r.id),
      action: r.action,
      resourceType: r.resource_type,
      resourceId: r.resource_id,
      actor: r.actor_public_id
        ? { id: r.actor_public_id, email: r.actor_email }
        : null,
      ipAddress: formatIpBuffer(r.ip_address),
      userAgent: r.user_agent,
      metadata: parseJson(r.metadata),
      createdAt: r.created_at,
    })),
    pagination,
    total
  );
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

function mysqlDatetime(value) {
  const d = value instanceof Date ? value : new Date(value);
  return d.toISOString().slice(0, 23).replace('T', ' ');
}

function formatIpBuffer(buf) {
  if (!buf || !Buffer.isBuffer(buf)) {
    if (typeof buf === 'string') return buf;
    return null;
  }
  if (buf.length === 4) {
    return [buf[0], buf[1], buf[2], buf[3]].join('.');
  }
  if (buf.length === 16) {
    const parts = [];
    for (let i = 0; i < 16; i += 2) {
      parts.push(buf.readUInt16BE(i).toString(16));
    }
    return parts.join(':');
  }
  return null;
}

module.exports = { record, listInOrg };
