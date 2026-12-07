'use strict';

const express = require('express');
const asyncHandler = require('../../utils/asyncHandler');
const { validateBody } = require('../../middleware/validate');
const { requireOrgRole } = require('../authz/authz');
const controller = require('./members.controller');
const { inviteSchema, updateMemberSchema } = require('./members.validation');

// mergeParams: inherit :orgId from the parent router.
const router = express.Router({ mergeParams: true });

// Reads: members (admin+ not required to see teammates).
router.get('/', asyncHandler(controller.list));

// Writes require admin+. The service enforces owner-only paths on top.
router.post(
  '/invites',
  requireOrgRole('admin'),
  validateBody(inviteSchema),
  asyncHandler(controller.invite)
);
router.delete(
  '/invites/:inviteId',
  requireOrgRole('admin'),
  asyncHandler(controller.cancelInvite)
);

router.patch(
  '/:userId',
  requireOrgRole('admin'),
  validateBody(updateMemberSchema),
  asyncHandler(controller.updateRole)
);
router.delete(
  '/:userId',
  requireOrgRole('admin'),
  asyncHandler(controller.remove)
);

module.exports = router;
