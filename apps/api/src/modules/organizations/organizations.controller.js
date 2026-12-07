'use strict';

const service = require('./organizations.service');
const { parsePagination } = require('../../utils/pagination');

async function list(req, res) {
  // Listing "orgs I belong to" is a user-level concept; API keys are already
  // org-scoped. Return a single-entry list for the key's org so the UI shim
  // still works, but reject outright for the create endpoint below.
  if (!req.auth && req.apiKey) {
    const org = await service.getByInternalIdForApiKey(req.apiKey.organizationId);
    res.status(200).json({ data: [org], pagination: { page: 1, pageSize: 1, total: 1, totalPages: 1 } });
    return;
  }
  const pagination = parsePagination(req.query);
  const result = await service.listForUser(req.auth.userId, pagination);
  res.status(200).json(result);
}

async function get(req, res) {
  const org = await service.getById(req.membership.organizationId, req.membership.role);
  res.status(200).json({ organization: org });
}

async function create(req, res) {
  if (!req.auth) {
    const ApiError = require('../../utils/ApiError');
    throw ApiError.forbidden('Creating organizations is not permitted via API key', {
      code: 'API_KEY_FORBIDDEN',
    });
  }
  const org = await service.create(req.auth.userId, req.body);
  res.status(201).json({ organization: org });
}

async function update(req, res) {
  const org = await service.update(
    req.membership.organizationId,
    req.membership.role,
    req.body
  );
  res.status(200).json({ organization: org });
}

module.exports = { list, get, create, update };
