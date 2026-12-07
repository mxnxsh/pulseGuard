'use strict';

const service = require('./audit.service');
const { parsePagination } = require('../../utils/pagination');
const { listAuditQuerySchema } = require('./audit.validation');

async function list(req, res) {
  const pagination = parsePagination(req.query);
  const filters = listAuditQuerySchema.parse(req.query);
  const result = await service.listInOrg(req.membership.organizationId, pagination, filters);
  res.status(200).json(result);
}

module.exports = { list };
