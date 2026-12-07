'use strict';

const service = require('./status.service');

async function getPublicStatus(req, res) {
  const data = await service.getPublicStatus(req.params.orgSlug, req.params.projectSlug);
  // Short cache so a status check storm doesn't hammer MySQL. Vary only on
  // the URL; no auth header is accepted on this route anyway.
  res.setHeader('Cache-Control', 'public, max-age=30');
  res.status(200).json(data);
}

module.exports = { getPublicStatus };
