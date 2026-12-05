'use strict';

const { db } = require('../../../api/src/db');
const logger = require('../../../api/src/utils/logger');

/**
 * Persists a single check result idempotently and updates the monitor's
 * last_run_at + cached TLS cert expiry. The check_id column is UNIQUE, so a
 * retried job that reuses the same check_id will not create a duplicate row.
 *
 * Phase 15: now also writes response_headers, response_body_preview,
 * response_size_bytes, cert_expires_at, and failed_assertions on the result
 * row.
 *
 * @param {object} params
 * @param {number} params.organizationId
 * @param {number} params.monitorId
 * @param {string} params.checkId
 * @param {{
 *   status: string,
 *   httpStatus: number|null,
 *   latencyMs: number|null,
 *   errorCode: string|null,
 *   responseHeaders: object|null,
 *   responseBodyPreview: string|null,
 *   responseSizeBytes: number|null,
 *   certExpiresAt: string|null,
 * }} params.result
 * @param {Array<object>} [params.failedAssertions]
 * @param {string} [params.region]
 * @returns {Promise<{ inserted: boolean }>}
 */
async function persistResult({
  organizationId,
  monitorId,
  checkId,
  result,
  failedAssertions = [],
  region = 'default',
}) {
  const [insert] = await db.query(
    `INSERT IGNORE INTO monitor_check_results
       (organization_id, monitor_id, check_id, region, status, http_status,
        latency_ms, error_code, response_headers, response_body_preview,
        response_size_bytes, cert_expires_at, failed_assertions, checked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(3))`,
    [
      organizationId,
      monitorId,
      checkId,
      region,
      result.status,
      result.httpStatus,
      result.latencyMs,
      result.errorCode,
      result.responseHeaders ? JSON.stringify(result.responseHeaders) : null,
      result.responseBodyPreview ?? null,
      result.responseSizeBytes ?? null,
      result.certExpiresAt ? mysqlDatetime(result.certExpiresAt) : null,
      failedAssertions.length > 0 ? JSON.stringify(failedAssertions) : null,
    ]
  );

  const inserted = insert.affectedRows === 1;
  if (!inserted) {
    logger.debug('Duplicate check result ignored', { checkId });
    return { inserted: false };
  }

  await db.query('UPDATE monitors SET last_run_at = UTC_TIMESTAMP(3) WHERE id = ?', [monitorId]);
  return { inserted: true };
}

function mysqlDatetime(isoString) {
  // Convert "2027-01-15T10:00:00.000Z" to "2027-01-15 10:00:00.000"
  // MySQL DATETIME(3) accepts this form via its parser.
  return isoString.slice(0, 23).replace('T', ' ');
}

module.exports = { persistResult };
