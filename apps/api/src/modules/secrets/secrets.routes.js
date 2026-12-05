'use strict';

const express = require('express');
const asyncHandler = require('../../utils/asyncHandler');
const { validateBody } = require('../../middleware/validate');
const { requireOrgRole } = require('../authz/authz');
const controller = require('./secrets.controller');
const { createSecretSchema, updateSecretSchema } = require('./secrets.validation');

// All routes are mounted inside /organizations/:orgId/… so requireOrgMembership
// has already run and req.membership is populated.
const router = express.Router({ mergeParams: true });

router.get('/', asyncHandler(controller.list));
router.get('/:secretId', asyncHandler(controller.get));

// Any mutation requires admin+ — secrets can hold production credentials,
// so engineers should not be able to overwrite or delete them.
router.post(
  '/',
  requireOrgRole('admin'),
  validateBody(createSecretSchema),
  asyncHandler(controller.create)
);
router.patch(
  '/:secretId',
  requireOrgRole('admin'),
  validateBody(updateSecretSchema),
  asyncHandler(controller.update)
);
router.delete('/:secretId', requireOrgRole('admin'), asyncHandler(controller.remove));

module.exports = router;
