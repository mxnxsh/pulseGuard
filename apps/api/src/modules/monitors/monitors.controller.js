'use strict';

const service = require('./monitors.service');
const audit = require('../audit/audit.service');
const { parsePagination } = require('../../utils/pagination');
const { listMonitorsQuerySchema } = require('./monitors.validation');

async function list(req, res) {
  const pagination = parsePagination(req.query);
  const filters = listMonitorsQuerySchema.parse(req.query);
  const result = await service.list(
    req.membership.organizationId,
    req.params.projectId,
    pagination,
    filters
  );
  res.status(200).json(result);
}

async function get(req, res) {
  const monitor = await service.getById(
    req.membership.organizationId,
    req.params.projectId,
    req.params.monitorId
  );
  res.status(200).json({ monitor });
}

async function create(req, res) {
  const monitor = await service.create(
    req.membership.organizationId,
    req.params.projectId,
    req.body
  );
  await audit.record({
    organizationId: req.membership.organizationId,
    actorUserId: req.auth?.userId,
    action: 'monitor.create',
    resourceType: 'monitor',
    resourceId: monitor.id,
    metadata: { name: monitor.name, url: monitor.url, method: monitor.method },
    req,
  });
  res.status(201).json({ monitor });
}

async function update(req, res) {
  const before = await service.getById(
    req.membership.organizationId,
    req.params.projectId,
    req.params.monitorId
  );
  const monitor = await service.update(
    req.membership.organizationId,
    req.params.projectId,
    req.params.monitorId,
    req.body
  );
  await audit.record({
    organizationId: req.membership.organizationId,
    actorUserId: req.auth?.userId,
    action: 'monitor.update',
    resourceType: 'monitor',
    resourceId: monitor.id,
    // Only record field keys that changed, not full values (can be large).
    metadata: { changed: Object.keys(req.body || {}), before: { status: before.status } },
    req,
  });
  res.status(200).json({ monitor });
}

async function pause(req, res) {
  const monitor = await service.setStatus(
    req.membership.organizationId,
    req.params.projectId,
    req.params.monitorId,
    'paused'
  );
  await audit.record({
    organizationId: req.membership.organizationId,
    actorUserId: req.auth?.userId,
    action: 'monitor.pause',
    resourceType: 'monitor',
    resourceId: monitor.id,
    req,
  });
  res.status(200).json({ monitor });
}

async function resume(req, res) {
  const monitor = await service.setStatus(
    req.membership.organizationId,
    req.params.projectId,
    req.params.monitorId,
    'active'
  );
  await audit.record({
    organizationId: req.membership.organizationId,
    actorUserId: req.auth?.userId,
    action: 'monitor.resume',
    resourceType: 'monitor',
    resourceId: monitor.id,
    req,
  });
  res.status(200).json({ monitor });
}

async function remove(req, res) {
  await service.remove(req.membership.organizationId, req.params.projectId, req.params.monitorId);
  await audit.record({
    organizationId: req.membership.organizationId,
    actorUserId: req.auth?.userId,
    action: 'monitor.delete',
    resourceType: 'monitor',
    resourceId: req.params.monitorId,
    req,
  });
  res.status(204).send();
}

async function run(req, res) {
  const result = await service.runNow(
    req.membership.organizationId,
    req.params.projectId,
    req.params.monitorId
  );
  await audit.record({
    organizationId: req.membership.organizationId,
    actorUserId: req.auth?.userId,
    action: 'monitor.run',
    resourceType: 'monitor',
    resourceId: req.params.monitorId,
    metadata: { checkId: result.checkId, enqueued: result.enqueued },
    req,
  });
  // 202 Accepted when enqueued for async processing; 200 when queue is disabled.
  res.status(result.enqueued ? 202 : 200).json(result);
}

async function bulk(req, res) {
  const result = await service.bulk(
    req.membership.organizationId,
    req.params.projectId,
    req.body.action,
    req.body.monitorIds
  );
  await audit.record({
    organizationId: req.membership.organizationId,
    actorUserId: req.auth?.userId,
    action: `monitor.bulk.${req.body.action}`,
    resourceType: 'monitor',
    resourceId: null,
    metadata: {
      requested: req.body.monitorIds.length,
      succeeded: result.counts.succeeded,
      failed: result.counts.failed,
    },
    req,
  });
  res.status(200).json(result);
}

module.exports = { list, get, create, update, pause, resume, remove, run, bulk };
