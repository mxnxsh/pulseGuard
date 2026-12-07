'use strict';

const { db } = require('../../../api/src/db');
const { env } = require('../../../api/src/config/env');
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
 * Phase 19: if the job carries a `region` field, this worker only processes
 * the job when `region === WORKER_REGION`. Mismatched regions let the job
 * expire naturally; in a multi-region deployment each region's worker
 * filters this way so all N regions converge on their own subset of jobs
 * without coordination.
 */
async function processCheckJob(job) {
  const { monitorId, organizationId, checkId, region: jobRegion } = job.data;

  // Phase 19 — region fan-out. A job with a specific region is bound to that
  // region's worker; a job without a region runs on any worker and takes
  // this worker's WORKER_REGION as its tag.
  const effectiveRegion = jobRegion || env.WORKER_REGION;
  if (jobRegion && jobRegion !== env.WORKER_REGION) {
    logger.debug('Check job for a different region; skipping', {
      checkId,
      jobRegion,
      workerRegion: env.WORKER_REGION,
    });
    return { skipped: 'wrong_region' };
  }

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

  const failedAssertions = evaluateAssertions(result, assertionRows);
  if (failedAssertions.length > 0 && result.status === 'success') {
    result.status = 'failure';
    result.errorCode = result.errorCode || 'ASSERTION_FAILED';
  }

  const { inserted } = await persistResult({
    organizationId: effectiveOrgId,
    monitorId: monitor.id,
    checkId,
    region: effectiveRegion,
    result,
    failedAssertions,
  });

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
    region: effectiveRegion,
    status: result.status,
    httpStatus: result.httpStatus,
    latencyMs: result.latencyMs,
    failedAssertions: failedAssertions.length,
    certExpiresAt: result.certExpiresAt,
  });

  return result;
}

module.exports = { processCheckJob };
