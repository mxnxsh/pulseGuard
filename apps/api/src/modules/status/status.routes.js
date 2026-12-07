'use strict';

const express = require('express');
const rateLimit = require('express-rate-limit');
const asyncHandler = require('../../utils/asyncHandler');
const { buildStore } = require('../../middleware/rateLimiterStore');
const controller = require('./status.controller');

/**
 * Public status endpoints. Unauthenticated; rate limited more aggressively
 * than the auth endpoints because the reach is broader (a status URL is
 * usually linked from a public page).
 *
 * URL shape: /status/:orgSlug/:projectSlug
 *
 * The response is deliberately minimal — current status per monitor + the
 * three most recent incidents in the project + any active maintenance
 * windows covering the project. No internal ids, no latency details, no
 * audit metadata.
 */
const router = express.Router();

const publicLimiter = rateLimit({
  windowMs: 60_000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  store: buildStore({ prefix: 'public-status' }),
  message: {
    error: { code: 'RATE_LIMITED', message: 'Too many requests. Please try again shortly.' },
  },
});

router.get(
  '/:orgSlug/:projectSlug',
  publicLimiter,
  asyncHandler(controller.getPublicStatus)
);

module.exports = router;
