'use strict';

const service = require('./secrets.service');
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
    req.auth.userId,
    req.body
  );
  res.status(201).json({ secret });
}

async function update(req, res) {
  const secret = await service.update(
    req.membership.organizationId,
    Number(req.params.secretId),
    req.body
  );
  res.status(200).json({ secret });
}

async function remove(req, res) {
  await service.remove(req.membership.organizationId, Number(req.params.secretId));
  res.status(204).send();
}

module.exports = { list, get, create, update, remove };
