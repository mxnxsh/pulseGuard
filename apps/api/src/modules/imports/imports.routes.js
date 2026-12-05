'use strict';

const express = require('express');
const asyncHandler = require('../../utils/asyncHandler');
const { validateBody } = require('../../middleware/validate');
const { requireOrgRole } = require('../authz/authz');
const controller = require('./imports.controller');
const { previewSchema, commitSchema } = require('./imports.validation');

// mergeParams inherits :orgId and :projectId from the project router mount.
const router = express.Router({ mergeParams: true });

// Preview is a validation / parse-only call: no DB writes. Still requires
// engineer+ so random viewers can't abuse it to burn CPU parsing huge specs.
// The app-level body parser is bumped to 5MB (see app.js) to accommodate
// OpenAPI specs and Postman collections; the service further caps content
// length in validation.
router.post(
  '/preview',
  requireOrgRole('engineer'),
  validateBody(previewSchema),
  asyncHandler(controller.preview)
);

router.post(
  '/commit',
  requireOrgRole('engineer'),
  validateBody(commitSchema),
  asyncHandler(controller.commit)
);

module.exports = router;
