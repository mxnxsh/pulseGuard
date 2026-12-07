'use strict';

/**
 * CLI entry point for the anomaly detection scan. Intended to run on a
 * schedule (e.g. hourly, after `maintenance:rollup`); idempotent — opens at
 * most one anomaly incident per monitor per hour via dedupe_key.
 *
 * Usage: node scripts/anomaly-scan.js
 */

const { scan } = require('../apps/api/src/modules/intelligence/anomaly.service');
const { disconnectDB } = require('../apps/api/src/db');
const logger = require('../apps/api/src/utils/logger');

scan()
  .then((summary) => {
    logger.info('Anomaly scan CLI complete', summary);
  })
  .catch((error) => {
    logger.error('Anomaly scan CLI failed', { message: error.message });
    process.exitCode = 1;
  })
  .finally(async () => {
    await disconnectDB().catch(() => {});
  });
