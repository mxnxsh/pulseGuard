'use strict';

const RedisStore = require('rate-limit-redis').default || require('rate-limit-redis');
const { env } = require('../config/env');
const { getRedis } = require('../redis');
const logger = require('../utils/logger');

/**
 * Builds the rate-limiter store used by `express-rate-limit`.
 *
 * Returns a shared Redis-backed store when Redis is reachable (set via env;
 * the queue already requires Redis in any realistic deploy). Falls back to
 * express-rate-limit's default in-memory store when Redis isn't available.
 *
 * The RedisStore commands rely on hash-based sliding counters at the Redis
 * side, so multiple API instances sharing the same Redis cluster share one
 * rate-limit state — which is the point of Phase 19: a multi-instance API
 * deployment can't accidentally give 2× the quota just by scaling out.
 *
 * `prefix` lets us share one Redis across unrelated limiters; the auth
 * limiter uses a distinct prefix so its counters don't collide with the
 * baseline limiter.
 */
function buildStore({ prefix }) {
  // In tests we always use the memory store so suites stay hermetic even
  // when a local Redis isn't up.
  if (env.NODE_ENV === 'test' || !env.QUEUE_ENABLED) {
    return undefined; // express-rate-limit uses MemoryStore by default
  }
  try {
    const client = getRedis();
    return new RedisStore({
      prefix: `rl:${prefix}:`,
      sendCommand: (...args) => client.call(...args),
    });
  } catch (error) {
    logger.warn('Falling back to in-memory rate-limit store', { message: error.message });
    return undefined;
  }
}

module.exports = { buildStore };
