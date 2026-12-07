'use strict';

const express = require('express');
const { db } = require('../../db');
const { env } = require('../../config/env');
const { pingRedis } = require('../../redis');

const router = express.Router();

const startedAt = Date.now();

/**
 * Liveness probe: process is up and able to respond. Does not check dependencies.
 */
router.get('/live', (_req, res) => {
  res.status(200).json({ status: 'ok' });
});

/**
 * Readiness probe: process is ready to serve traffic. Verifies the database is
 * reachable. Returns 503 when a dependency is unhealthy.
 */
router.get('/ready', async (_req, res) => {
  const checks = { database: 'unknown' };
  let healthy = true;

  try {
    await db.query('SELECT 1');
    checks.database = 'ok';
  } catch (_error) {
    checks.database = 'unavailable';
    healthy = false;
  }

  // Redis is only a readiness dependency when the queue is enabled.
  let queueDepth = null;
  let backpressure = false;
  if (env.QUEUE_ENABLED) {
    const redisOk = await pingRedis();
    checks.redis = redisOk ? 'ok' : 'unavailable';
    if (!redisOk) {
      healthy = false;
    }
    // Phase 19 — surface queue depth + backpressure flag so the UI can show
    // a banner and monitoring systems can alert on sustained saturation.
    try {
      // eslint-disable-next-line global-require
      const { getQueueDepth } = require('../../queues/checkQueue');
      queueDepth = await getQueueDepth();
      backpressure = queueDepth >= env.QUEUE_BACKPRESSURE_THRESHOLD;
    } catch (_e) {
      // Non-fatal — readiness doesn't fail on queue depth probing.
    }
  }

  res.status(healthy ? 200 : 503).json({
    status: healthy ? 'ok' : 'degraded',
    uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
    checks,
    queue:
      env.QUEUE_ENABLED
        ? {
            depth: queueDepth,
            threshold: env.QUEUE_BACKPRESSURE_THRESHOLD,
            backpressure,
          }
        : null,
    region: env.WORKER_REGION,
  });
});

module.exports = router;
