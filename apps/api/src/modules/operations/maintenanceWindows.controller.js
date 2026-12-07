'use strict';

const service = require('./maintenanceWindows.service');
const audit = require('../audit/audit.service');
const { parsePagination } = require('../../utils/pagination');

async function list(req, res) {
  const pagination = parsePagination(req.query);
  const result = await service.list(req.membership.organizationId, pagination);
  res.status(200).json(result);
}

async function get(req, res) {
  const window = await service.getById(req.membership.organizationId, req.params.windowId);
  res.status(200).json({ window });
}

async function create(req, res) {
  const window = await service.create(
    req.membership.organizationId,
    req.auth?.userId,
    req.body
  );
  await audit.record({
    organizationId: req.membership.organizationId,
    actorUserId: req.auth?.userId,
    action: 'maintenance_window.create',
    resourceType: 'maintenance_window',
    resourceId: window.id,
    metadata: {
      reason: window.reason,
      scope: window.monitorId ? 'monitor' : window.projectId ? 'project' : 'organization',
    },
    req,
  });
  res.status(201).json({ window });
}

async function update(req, res) {
  const window = await service.update(
    req.membership.organizationId,
    req.params.windowId,
    req.body
  );
  await audit.record({
    organizationId: req.membership.organizationId,
    actorUserId: req.auth?.userId,
    action: 'maintenance_window.update',
    resourceType: 'maintenance_window',
    resourceId: window.id,
    metadata: { changed: Object.keys(req.body || {}) },
    req,
  });
  res.status(200).json({ window });
}

async function remove(req, res) {
  await service.remove(req.membership.organizationId, req.params.windowId);
  await audit.record({
    organizationId: req.membership.organizationId,
    actorUserId: req.auth?.userId,
    action: 'maintenance_window.delete',
    resourceType: 'maintenance_window',
    resourceId: req.params.windowId,
    req,
  });
  res.status(204).send();
}

module.exports = { list, get, create, update, remove };
