'use strict';

/**
 * CLI entry point for hourly latency rollups. Intended to run on a schedule
 * (e.g. every 10 minutes); idempotent — recomputing a bucket is safe.
 *
 * Usage: node scripts/rollup.js
 */

const { backfillRecent } = require('../apps/api/src/modules/maintenance/rollup.service');
const { disconnectDB } = require('../apps/api/src/db');
const logger = require('../apps/api/src/utils/logger');

backfillRecent()
  .then((summary) => {
    logger.info('Rollup CLI complete', summary);
  })
  .catch((error) => {
    logger.error('Rollup CLI failed', { message: error.message });
    process.exitCode = 1;
  })
  .finally(async () => {
    await disconnectDB().catch(() => {});
  });
