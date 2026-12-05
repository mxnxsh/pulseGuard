'use strict';

const { db } = require('../../../api/src/db');
const logger = require('../../../api/src/utils/logger');
const { runCheck } = require('../services/httpChecker');
const { persistResult } = require('../services/resultStore');
const { evaluateAssertions } = require('../services/assertions');
const { evaluateAfterCheck } = require('../../../api/src/modules/incidents/incidents.service');
const { loadOrgSecretsPlain } = require('../../../api/src/modules/secrets/secrets.service');
const { substituteSecrets, substituteHeaders } = require('../../../api/src/utils/templating');

/**
 * Processes a single monitor-check job.
 *
 * Phase 15 pipeline:
 *   1. Load monitor + its assertions
 *   2. Load org's secrets map (decrypted, in-memory only)
 *   3. Substitute ${{secrets.NAME}} in headers + body — never persisted
 *   4. Run the SSRF-safe HTTP check with full capture
 *   5. Evaluate assertions against the captured response
 *   6. Downgrade status to 'failure' if any assertion failed (even when
 *      HTTP status was in the expected range)
 *   7. Persist the result + failed-assertion list
 *   8. Hand off to incident evaluation
 *
 * Job data: { monitorId, organizationId, checkId }
 */
async function processCheckJob(job) {
  const { monitorId, organizationId, checkId } = job.data;

  const [monitorRows] = await db.query(
    `SELECT id, organization_id, target_url, method, timeout_ms,
            expected_status_min, expected_status_max, request_headers, request_body, status
     FROM monitors WHERE id = ?`,
    [monitorId]
  );
  const monitor = monitorRows[0];

  if (!monitor) {
    logger.warn('Check job for missing monitor; skipping', { monitorId, checkId });
    return { skipped: 'monitor_not_found' };
  }
  if (monitor.status !== 'active') {
    logger.debug('Check job for non-active monitor; skipping', {
      monitorId,
      status: monitor.status,
    });
    return { skipped: 'monitor_not_active' };
  }

  const [assertionRows] = await db.query(
    `SELECT id, type, target, operator, expected
     FROM monitor_assertions WHERE monitor_id = ? ORDER BY id`,
    [monitorId]
  );

  // Resolve secrets just-in-time and only for this org. Plain values never
  // leave this function's stack — they're not logged, not persisted, and
  // not re-sent as part of the result.
  const effectiveOrgId = organizationId ?? monitor.organization_id;
  const secrets = await loadOrgSecretsPlain(effectiveOrgId);

  const headers = substituteHeaders(monitor.request_headers || {}, secrets);
  const body = substituteSecrets(monitor.request_body, secrets);

  const result = await runCheck({
    url: monitor.target_url,
    method: monitor.method,
    timeoutMs: monitor.timeout_ms,
    expectedStatusMin: monitor.expected_status_min,
    expectedStatusMax: monitor.expected_status_max,
    requestHeaders: headers,
    requestBody: body,
  });

  // Phase 15: assertions are a second gate. Even if HTTP status is "healthy",
  // a failing assertion (e.g. response body missing an expected field) means
  // the check is a failure.
  const failedAssertions = evaluateAssertions(result, assertionRows);
  if (failedAssertions.length > 0 && result.status === 'success') {
    result.status = 'failure';
    result.errorCode = result.errorCode || 'ASSERTION_FAILED';
  }

  const { inserted } = await persistResult({
    organizationId: effectiveOrgId,
    monitorId: monitor.id,
    checkId,
    result,
    failedAssertions,
  });

  // Only evaluate incidents when a new result was persisted — a duplicate
  // retry must not double-count toward the failure/recovery thresholds.
  if (inserted) {
    try {
      await evaluateAfterCheck({ monitorId: monitor.id, organizationId: effectiveOrgId });
    } catch (error) {
      logger.error('Incident evaluation failed', {
        monitorId: monitor.id,
        checkId,
        message: error.message,
      });
    }
  }

  logger.info('Check completed', {
    monitorId: monitor.id,
    checkId,
    status: result.status,
    httpStatus: result.httpStatus,
    latencyMs: result.latencyMs,
    failedAssertions: failedAssertions.length,
    certExpiresAt: result.certExpiresAt,
  });

  return result;
}

module.exports = { processCheckJob };
