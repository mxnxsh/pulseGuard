'use strict';

const express = require('express');
const asyncHandler = require('../../utils/asyncHandler');
const { validateBody } = require('../../middleware/validate');
const { requireOrgRole } = require('../authz/authz');
const controller = require('./maintenanceWindows.controller');
const { createSchema, updateSchema } = require('./maintenanceWindows.validation');

const router = express.Router({ mergeParams: true });

router.get('/', asyncHandler(controller.list));
router.get('/:windowId', asyncHandler(controller.get));

router.post(
  '/',
  requireOrgRole('engineer'),
  validateBody(createSchema),
  asyncHandler(controller.create)
);
router.patch(
  '/:windowId',
  requireOrgRole('engineer'),
  validateBody(updateSchema),
  asyncHandler(controller.update)
);
router.delete('/:windowId', requireOrgRole('engineer'), asyncHandler(controller.remove));

module.exports = router;
