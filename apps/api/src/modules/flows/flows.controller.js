'use strict';

const service = require('./flows.service');
const { parsePagination } = require('../../utils/pagination');
const { listFlowsQuerySchema } = require('./flows.validation');

async function list(req, res) {
  const pagination = parsePagination(req.query);
  const filters = listFlowsQuerySchema.parse(req.query);
  const result = await service.list(
    req.membership.organizationId,
    req.params.projectId,
    pagination,
    filters
  );
  res.status(200).json(result);
}

async function get(req, res) {
  const flow = await service.getById(
    req.membership.organizationId,
    req.params.projectId,
    req.params.flowId
  );
  res.status(200).json({ flow });
}

async function create(req, res) {
  const flow = await service.create(
    req.membership.organizationId,
    req.params.projectId,
    req.user?.id,
    req.body
  );
  res.status(201).json({ flow });
}

async function update(req, res) {
  const flow = await service.update(
    req.membership.organizationId,
    req.params.projectId,
    req.params.flowId,
    req.body
  );
  res.status(200).json({ flow });
}

async function pause(req, res) {
  const flow = await service.setStatus(
    req.membership.organizationId,
    req.params.projectId,
    req.params.flowId,
    'paused'
  );
  res.status(200).json({ flow });
}

async function resume(req, res) {
  const flow = await service.setStatus(
    req.membership.organizationId,
    req.params.projectId,
    req.params.flowId,
    'active'
  );
  res.status(200).json({ flow });
}

async function remove(req, res) {
  await service.remove(req.membership.organizationId, req.params.projectId, req.params.flowId);
  res.status(204).send();
}

async function run(req, res) {
  const result = await service.runNow(
    req.membership.organizationId,
    req.params.projectId,
    req.params.flowId
  );
  res.status(result.enqueued ? 202 : 200).json(result);
}

async function history(req, res) {
  const pagination = parsePagination(req.query);
  const result = await service.listCheckResults(
    req.membership.organizationId,
    req.params.projectId,
    req.params.flowId,
    pagination
  );
  res.status(200).json(result);
}

module.exports = { list, get, create, update, pause, resume, remove, run, history };
