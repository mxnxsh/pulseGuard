'use strict';

const express = require('express');
const asyncHandler = require('../../utils/asyncHandler');
const controller = require('./exports.controller');

// mergeParams inherits :orgId and :projectId from the project router.
// Members can export (reads are already member-only everywhere).
const router = express.Router({ mergeParams: true });

router.get('/check-history.csv', asyncHandler(controller.checkHistory));
router.get('/incidents.csv', asyncHandler(controller.incidents));

module.exports = router;
