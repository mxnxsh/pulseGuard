'use strict';

const express = require('express');
const asyncHandler = require('../../utils/asyncHandler');
const { validateBody } = require('../../middleware/validate');
const { requireOrgRole } = require('../authz/authz');
const controller = require('./flows.controller');
const { createFlowSchema, updateFlowSchema } = require('./flows.validation');

// mergeParams: inherit :orgId and :projectId from parent router.
const router = express.Router({ mergeParams: true });

router.get('/', asyncHandler(controller.list));
router.get('/:flowId', asyncHandler(controller.get));
router.get('/:flowId/checks', asyncHandler(controller.history));

router.post(
  '/',
  requireOrgRole('engineer'),
  validateBody(createFlowSchema),
  asyncHandler(controller.create)
);
router.patch(
  '/:flowId',
  requireOrgRole('engineer'),
  validateBody(updateFlowSchema),
  asyncHandler(controller.update)
);
router.post('/:flowId/pause', requireOrgRole('engineer'), asyncHandler(controller.pause));
router.post('/:flowId/resume', requireOrgRole('engineer'), asyncHandler(controller.resume));
router.post('/:flowId/run', requireOrgRole('engineer'), asyncHandler(controller.run));
router.delete('/:flowId', requireOrgRole('engineer'), asyncHandler(controller.remove));

module.exports = router;
