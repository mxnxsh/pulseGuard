'use strict';

const express = require('express');
const asyncHandler = require('../../utils/asyncHandler');
const { requireOrgRole } = require('../authz/authz');
const controller = require('./audit.controller');

// Audit log reads are admin+. Members at lower roles have no visibility into
// who did what — that's deliberate.
const router = express.Router({ mergeParams: true });

router.get('/', requireOrgRole('admin'), asyncHandler(controller.list));

module.exports = router;
