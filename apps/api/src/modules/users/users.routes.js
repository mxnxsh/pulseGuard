'use strict';

const express = require('express');
const asyncHandler = require('../../utils/asyncHandler');
const authenticate = require('../../middleware/authenticate');
const ApiError = require('../../utils/ApiError');
const { getCurrentUser } = require('../auth/auth.service');

const router = express.Router();

/**
 * GET /users/me — returns the authenticated user's profile.
 * Requires a Bearer token; API keys have no associated user and get 403.
 */
router.get(
  '/me',
  authenticate(),
  asyncHandler(async (req, res) => {
    if (!req.auth) {
      throw ApiError.forbidden('/users/me is not available via API key', {
        code: 'API_KEY_FORBIDDEN',
      });
    }
    const user = await getCurrentUser(req.auth.userId);
    res.status(200).json({ user });
  })
);

module.exports = router;
