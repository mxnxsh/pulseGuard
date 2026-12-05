'use strict';

const service = require('./imports.service');
const ApiError = require('../../utils/ApiError');

async function preview(req, res) {
  const { source, content, baseUrl } = req.body;
  let result;
  try {
    if (source === 'curl') {
      result = service.previewFromCurl(content);
    } else if (source === 'openapi') {
      result = service.previewFromOpenApi(content, { baseUrl });
    } else {
      // Postman
      result = service.previewFromPostman(content);
    }
  } catch (error) {
    // Parse errors are user input problems; translate to 400.
    throw ApiError.badRequest(`Import parse failed: ${error.message}`, {
      code: 'IMPORT_PARSE_ERROR',
    });
  }
  res.status(200).json(result);
}

async function commit(req, res) {
  const result = await service.commit(
    req.membership.organizationId,
    req.params.projectId,
    req.user?.id,
    req.body.candidates
  );
  res.status(201).json(result);
}

module.exports = { preview, commit };
