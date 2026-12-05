'use strict';

const { db, withTransaction } = require('../../db');
const { env } = require('../../config/env');
const logger = require('../../utils/logger');
const { getProvider: getEmailProvider, redactEmail } = require('./emailProvider');
const { getProvider: getSlackProvider } = require('./slackProvider');
const { getProvider: getWebhookProvider } = require('./webhookProvider');
const { isIncidentSuppressed } = require('../operations/maintenanceWindows.service');

/**
 * Notification delivery pipeline.
 *
 * enqueueForIncident inserts one `notification_deliveries` row per enabled
 * channel on the incident's org with a deterministic dedupe_key. The UNIQUE
 * (dedupe_key) constraint guarantees retried callers cannot double-enqueue.
 *
 * Phase 16: dispatcher now branches on `channel_type` — email goes through
 * the existing provider; slack/webhook use their own transports. Deliveries
 * destined for a monitor inside an active maintenance window are short-
 * circuited to 'cancelled' at claim time so no outbound message fires.
 */

/** @typedef {'incident_opened'|'incident_resolved'} NotificationEvent */

async function enqueueForIncident({ incidentId, organizationId, eventType }) {
  const [channels] = await db.query(
    `SELECT id FROM notification_channels
     WHERE organization_id = ? AND enabled = 1`,
    [organizationId]
  );
  if (channels.length === 0) {
    return { enqueued: 0 };
  }

  let enqueued = 0;
  for (const channel of channels) {
    const dedupeKey = buildDedupeKey({ incidentId, eventType, channelId: channel.id });
    const [result] = await db.query(
      `INSERT IGNORE INTO notification_deliveries
         (organization_id, incident_id, channel_id, dedupe_key, status,
          attempts, next_attempt_at)
       VALUES (?, ?, ?, ?, 'queued', 0, UTC_TIMESTAMP(3))`,
      [organizationId, incidentId, channel.id, dedupeKey]
    );
    if (result.affectedRows === 1) enqueued += 1;
  }
  if (enqueued > 0) {
    logger.info('Notifications enqueued', { incidentId, eventType, enqueued });
  }
  return { enqueued };
}

function buildDedupeKey({ incidentId, eventType, channelId }) {
  return `incident:${incidentId}:${eventType}:channel:${channelId}`;
}

async function dispatcherTick() {
  const claimed = await claimBatch();
  if (claimed.length === 0) return { processed: 0, sent: 0, retried: 0, failed: 0, suppressed: 0 };

  let sent = 0;
  let retried = 0;
  let failed = 0;
  let suppressed = 0;

  for (const row of claimed) {
    try {
      // Maintenance-window check: suppress and mark delivery cancelled. We
      // look up the row's monitor+project via the incident so a window at
      // any scope level correctly suppresses.
      if (await isIncidentSuppressed(row.incident_id)) {
        await db.query(
          `UPDATE notification_deliveries
           SET status = 'cancelled', last_error = 'maintenance window active', next_attempt_at = NULL
           WHERE id = ?`,
          [row.id]
        );
        suppressed += 1;
        logger.info('Notification suppressed by maintenance window', {
          deliveryId: row.id,
          incidentId: row.incident_id,
        });
        continue;
      }

      const outcome = await sendByType(row);
      await recordSuccess(row.id, outcome?.providerResponse);
      sent += 1;
    } catch (error) {
      const nextAction = await recordFailure(row, error);
      if (nextAction === 'retry') retried += 1;
      else failed += 1;
    }
  }
  return { processed: claimed.length, sent, retried, failed, suppressed };
}

async function claimBatch() {
  return withTransaction(async (conn) => {
    const [rows] = await conn.query(
      `SELECT d.id, d.attempts, d.dedupe_key, d.channel_id, d.incident_id,
              c.config_encrypted AS config, c.name AS channel_name, c.channel_type,
              i.public_id AS incident_public_id, i.title AS incident_title,
              i.status AS incident_status, i.monitor_id, i.project_id
       FROM notification_deliveries d
       JOIN notification_channels c ON c.id = d.channel_id
       JOIN incidents i ON i.id = d.incident_id
       WHERE d.status = 'queued'
         AND (d.next_attempt_at IS NULL OR d.next_attempt_at <= UTC_TIMESTAMP(3))
         AND c.enabled = 1
       ORDER BY d.next_attempt_at
       LIMIT ?
       FOR UPDATE SKIP LOCKED`,
      [env.NOTIFICATION_BATCH_SIZE]
    );
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const placeholders = ids.map(() => '?').join(',');
    await conn.query(
      `UPDATE notification_deliveries SET status = 'sending' WHERE id IN (${placeholders})`,
      ids
    );
    return rows;
  });
}

async function sendByType(row) {
  const config = normalizeConfig(row.config);
  if (row.channel_type === 'email') {
    const email = buildEmailForRow(row, config);
    return getEmailProvider().send(email);
  }
  if (row.channel_type === 'slack') {
    const slack = buildSlackForRow(row, config);
    return getSlackProvider().send(slack);
  }
  if (row.channel_type === 'webhook') {
    const payload = buildWebhookForRow(row, config);
    return getWebhookProvider().send(payload);
  }
  throw new Error(`Unknown channel type: ${row.channel_type}`);
}

async function recordSuccess(deliveryId, providerResponseId) {
  await db.query(
    `UPDATE notification_deliveries
     SET status = 'sent', sent_at = UTC_TIMESTAMP(3), last_error = NULL,
         next_attempt_at = NULL
     WHERE id = ?`,
    [deliveryId]
  );
  logger.info('Notification sent', { deliveryId, providerResponseId });
}

async function recordFailure(row, error) {
  const nextAttempts = row.attempts + 1;
  const maxAttempts = env.NOTIFICATION_MAX_ATTEMPTS;
  const errorMessage = truncate(error?.message || String(error), 500);
  if (nextAttempts >= maxAttempts) {
    await db.query(
      `UPDATE notification_deliveries
       SET status = 'failed', attempts = ?, last_error = ?, next_attempt_at = NULL
       WHERE id = ?`,
      [nextAttempts, errorMessage, row.id]
    );
    logger.warn('Notification permanently failed', {
      deliveryId: row.id,
      attempts: nextAttempts,
    });
    return 'failed';
  }
  const backoffMs = env.NOTIFICATION_BACKOFF_MS * 2 ** (nextAttempts - 1);
  await db.query(
    `UPDATE notification_deliveries
     SET status = 'queued', attempts = ?, last_error = ?,
         next_attempt_at = DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ? MICROSECOND)
     WHERE id = ?`,
    [nextAttempts, errorMessage, backoffMs * 1000, row.id]
  );
  logger.warn('Notification failed; will retry', {
    deliveryId: row.id,
    attempt: nextAttempts,
    backoffMs,
  });
  return 'retry';
}

function truncate(s, max) {
  if (!s) return null;
  return s.length > max ? s.slice(0, max) : s;
}

function buildEmailForRow(row, config) {
  if (!config.to || typeof config.to !== 'string') {
    throw new Error('Channel config missing "to"');
  }
  const opening = row.incident_status !== 'resolved';
  const subject = opening
    ? `[PulseGuard] Incident opened: ${row.incident_title}`
    : `[PulseGuard] Incident resolved: ${row.incident_title}`;
  const body = opening
    ? `An incident was opened for a monitored target.\n\nIncident: ${row.incident_public_id}\nTitle: ${row.incident_title}`
    : `A previously-open incident has been resolved.\n\nIncident: ${row.incident_public_id}\nTitle: ${row.incident_title}`;
  return {
    to: config.to,
    toRedacted: redactEmail(config.to),
    subject,
    text: body,
  };
}

function buildSlackForRow(row, config) {
  if (!config.webhookUrl) throw new Error('Channel config missing "webhookUrl"');
  const opening = row.incident_status !== 'resolved';
  const statusEmoji = opening ? ':rotating_light:' : ':white_check_mark:';
  const headline = opening
    ? `Incident opened: ${row.incident_title}`
    : `Incident resolved: ${row.incident_title}`;
  const text = `${statusEmoji} *PulseGuard — ${headline}*\nIncident ID: ${row.incident_public_id}`;
  return {
    webhookUrl: config.webhookUrl,
    text,
    // Slack blocks render nicer than fallback text; we send both so older
    // webhooks still show something useful.
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: headline } },
      {
        type: 'section',
        fields: [
          { type: 'mrkdwn', text: `*Incident:*\n${row.incident_public_id}` },
          { type: 'mrkdwn', text: `*Status:*\n${opening ? 'OPEN' : 'RESOLVED'}` },
        ],
      },
    ],
  };
}

function buildWebhookForRow(row, config) {
  if (!config.url) throw new Error('Channel config missing "url"');
  const opening = row.incident_status !== 'resolved';
  const event = opening ? 'incident.opened' : 'incident.resolved';
  const body = {
    event,
    sentAt: new Date().toISOString(),
    incident: {
      id: row.incident_public_id,
      title: row.incident_title,
      status: opening ? 'open' : 'resolved',
    },
  };
  return {
    url: config.url,
    body,
    hmacSecret: config.hmacSecret,
    hmacHeader: config.hmacHeader,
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

module.exports = {
  enqueueForIncident,
  dispatcherTick,
  buildEmailForRow,
  buildSlackForRow,
  buildWebhookForRow,
  buildDedupeKey,
};
