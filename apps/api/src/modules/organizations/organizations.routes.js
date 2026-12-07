'use strict';

const express = require('express');
const asyncHandler = require('../../utils/asyncHandler');
const authenticate = require('../../middleware/authenticate');
const { validateBody } = require('../../middleware/validate');
const { requireOrgMembership, requireOrgRole } = require('../authz/authz');
const controller = require('./organizations.controller');
const projectRoutes = require('../projects/projects.routes');
const incidentRoutes = require('../incidents/incidents.routes');
const channelRoutes = require('../notifications/channels.routes');
const secretRoutes = require('../secrets/secrets.routes');
const maintenanceWindowRoutes = require('../operations/maintenanceWindows.routes');
const auditRoutes = require('../audit/audit.routes');
const memberRoutes = require('../members/members.routes');
const apiKeyRoutes = require('../apiKeys/apiKeys.routes');
const {
  createOrganizationSchema,
  updateOrganizationSchema,
} = require('./organizations.validation');

const router = express.Router();

// Every organization route requires authentication.
router.use(authenticate());

// Collection endpoints (no specific org).
router.get('/', asyncHandler(controller.list));
router.post('/', validateBody(createOrganizationSchema), asyncHandler(controller.create));

// Single-org endpoints: membership is resolved and enforced here.
router.get('/:orgId', requireOrgMembership(), asyncHandler(controller.get));
router.patch(
  '/:orgId',
  requireOrgMembership(),
  requireOrgRole('admin'),
  validateBody(updateOrganizationSchema),
  asyncHandler(controller.update)
);

// Nested projects: membership must be established before entering the sub-router.
router.use('/:orgId/projects', requireOrgMembership(), projectRoutes);

// Nested incidents (read-only, org-scoped).
router.use('/:orgId/incidents', requireOrgMembership(), incidentRoutes);

// Notification channels (CRUD, admin+ for writes).
router.use('/:orgId/notification-channels', requireOrgMembership(), channelRoutes);

// Secrets (CRUD, admin+ for writes). Values never leave the server on reads.
router.use('/:orgId/secrets', requireOrgMembership(), secretRoutes);

// Maintenance windows (Phase 16): engineer+ writes, members read.
router.use(
  '/:orgId/maintenance-windows',
  requireOrgMembership(),
  maintenanceWindowRoutes
);

// Audit log (Phase 18): admin-only read access, scoped to the org.
router.use('/:orgId/audit', requireOrgMembership(), auditRoutes);

// Members + invites (Phase 18): members can list; admin+ for invites and
// role changes; owner-only paths are enforced in the service.
router.use('/:orgId/members', requireOrgMembership(), memberRoutes);

// API keys (Phase 18): admin+ for create/list/revoke.
router.use('/:orgId/api-keys', requireOrgMembership(), apiKeyRoutes);

module.exports = router;
