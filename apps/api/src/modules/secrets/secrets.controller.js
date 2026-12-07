'use strict';

const service = require('./secrets.service');
const audit = require('../audit/audit.service');
const { parsePagination } = require('../../utils/pagination');

async function list(req, res) {
  const pagination = parsePagination(req.query);
  const result = await service.list(req.membership.organizationId, pagination);
  res.status(200).json(result);
}

async function get(req, res) {
  const secret = await service.getById(
    req.membership.organizationId,
    Number(req.params.secretId)
  );
  res.status(200).json({ secret });
}

async function create(req, res) {
  const secret = await service.create(
    req.membership.organizationId,
    req.auth?.userId || null,
    req.body
  );
  await audit.record({
    organizationId: req.membership.organizationId,
    actorUserId: req.auth?.userId,
    action: 'secret.create',
    resourceType: 'secret',
    resourceId: String(secret.id),
    // Never include the value in audit metadata — only the name.
    metadata: { name: secret.name },
    req,
  });
  res.status(201).json({ secret });
}

async function update(req, res) {
  const secret = await service.update(
    req.membership.organizationId,
    Number(req.params.secretId),
    req.body
  );
  await audit.record({
    organizationId: req.membership.organizationId,
    actorUserId: req.auth?.userId,
    action: 'secret.update',
    resourceType: 'secret',
    resourceId: String(secret.id),
    metadata: { changed: Object.keys(req.body || {}).filter((k) => k !== 'value') },
    req,
  });
  res.status(200).json({ secret });
}

async function remove(req, res) {
  await service.remove(req.membership.organizationId, Number(req.params.secretId));
  await audit.record({
    organizationId: req.membership.organizationId,
    actorUserId: req.auth?.userId,
    action: 'secret.delete',
    resourceType: 'secret',
    resourceId: String(req.params.secretId),
    req,
  });
  res.status(204).send();
}

module.exports = { list, get, create, update, remove };
