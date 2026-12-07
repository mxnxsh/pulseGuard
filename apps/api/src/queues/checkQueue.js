'use strict';

const { Queue } = require('bullmq');
const { env } = require('../config/env');
const logger = require('../utils/logger');
const { connectionOptions } = require('../redis');
const { generatePublicId } = require('../utils/ids');

let queue = null;

/**
 * Returns the shared BullMQ check queue, creating it on first use. Returns null
 * when QUEUE_ENABLED is false so callers can no-op cleanly.
 * @returns {import('bullmq').Queue|null}
 */
function getCheckQueue() {
  if (!env.QUEUE_ENABLED) {
    return null;
  }
  if (!queue) {
    queue = new Queue(env.CHECK_QUEUE_NAME, {
      connection: connectionOptions,
      defaultJobOptions: {
        attempts: env.CHECK_JOB_ATTEMPTS,
        backoff: { type: 'exponential', delay: env.CHECK_JOB_BACKOFF_MS },
        removeOnComplete: { count: 1000 },
        removeOnFail: { count: 5000 },
      },
    });
  }
  return queue;
}

/**
 * Enqueues a check job. Generates a check_id used as the BullMQ jobId
 * (idempotency) and persisted with the result. No-ops when the queue is
 * disabled.
 *
 * Supports two kinds:
 *   - Monitor check: `{ monitorId, organizationId }` — default when `kind`
 *     is absent.
 *   - Flow run (Phase 17): `{ kind: 'flow', flowId, organizationId }`.
 *
 * The worker's `processCheckJob` branches on `kind` so both share the same
 * queue, concurrency pool, and retry policy.
 */
async function enqueueCheck(payload) {
  const checkId = generatePublicId();
  const q = getCheckQueue();
  if (!q) {
    logger.debug('Queue disabled; skipping enqueue', { payload });
    return { checkId, enqueued: false };
  }
  const jobName = payload.kind === 'flow' ? 'flow' : 'check';
  await q.add(jobName, { ...payload, checkId }, { jobId: checkId });
  return { checkId, enqueued: true };
}

/**
 * Returns a live snapshot of the queue depth. Used by the health endpoint and
 * the scheduler for backpressure decisions. Returns 0 when the queue is off.
 */
async function getQueueDepth() {
  const q = getCheckQueue();
  if (!q) return 0;
  const counts = await q.getJobCounts('waiting', 'active', 'delayed', 'prioritized');
  return Object.values(counts).reduce((a, b) => a + b, 0);
}

/**
 * Closes the queue if open.
 * @returns {Promise<void>}
 */
async function closeCheckQueue() {
  if (queue) {
    await queue.close();
    queue = null;
  }
}

module.exports = { getCheckQueue, enqueueCheck, closeCheckQueue, getQueueDepth };
