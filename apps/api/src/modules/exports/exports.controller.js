'use strict';

const service = require('./exports.service');

async function checkHistory(req, res) {
  await service.streamCheckHistory(
    req.membership.organizationId,
    req.params.projectId,
    res
  );
}

async function incidents(req, res) {
  await service.streamIncidents(
    req.membership.organizationId,
    req.params.projectId,
    res
  );
}

module.exports = { checkHistory, incidents };
