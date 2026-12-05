'use strict';

const service = require('./maintenanceWindows.service');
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
    req.user?.id,
    req.body
  );
  res.status(201).json({ window });
}

async function update(req, res) {
  const window = await service.update(
    req.membership.organizationId,
    req.params.windowId,
    req.body
  );
  res.status(200).json({ window });
}

async function remove(req, res) {
  await service.remove(req.membership.organizationId, req.params.windowId);
  res.status(204).send();
}

module.exports = { list, get, create, update, remove };
