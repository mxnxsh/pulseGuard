'use strict';

const express = require('express');
const asyncHandler = require('../../utils/asyncHandler');
const { validateBody } = require('../../middleware/validate');
const { requireOrgRole } = require('../authz/authz');
const controller = require('./apiKeys.controller');
const { createApiKeySchema } = require('./apiKeys.validation');

// API keys are admin-only to create/revoke. Reads are also admin — a token
// with 'monitors:write' scope should not be able to list other tokens.
const router = express.Router({ mergeParams: true });

router.get('/', requireOrgRole('admin'), asyncHandler(controller.list));
router.post(
  '/',
  requireOrgRole('admin'),
  validateBody(createApiKeySchema),
  asyncHandler(controller.create)
);
router.delete('/:keyId', requireOrgRole('admin'), asyncHandler(controller.remove));

module.exports = router;
