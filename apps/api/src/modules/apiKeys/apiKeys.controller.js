'use strict';

const service = require('./apiKeys.service');
const audit = require('../audit/audit.service');
const { parsePagination } = require('../../utils/pagination');

async function list(req, res) {
  const pagination = parsePagination(req.query);
  const result = await service.list(req.membership.organizationId, pagination);
  res.status(200).json(result);
}

async function create(req, res) {
  const result = await service.create(
    req.membership.organizationId,
    req.auth?.userId,
    req.body
  );
  await audit.record({
    organizationId: req.membership.organizationId,
    actorUserId: req.auth?.userId,
    action: 'api_key.create',
    resourceType: 'api_key',
    resourceId: result.id,
    metadata: { name: result.name, scopes: result.scopes },
    req,
  });
  res.status(201).json({ apiKey: result });
}

async function remove(req, res) {
  await service.revoke(req.membership.organizationId, req.params.keyId);
  await audit.record({
    organizationId: req.membership.organizationId,
    actorUserId: req.auth?.userId,
    action: 'api_key.revoke',
    resourceType: 'api_key',
    resourceId: req.params.keyId,
    req,
  });
  res.status(204).send();
}

module.exports = { list, create, remove };
