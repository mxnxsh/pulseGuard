'use strict';

const ApiError = require('../utils/ApiError');
const { verifyAccessToken } = require('../modules/auth/tokens');
const { resolveApiKey } = require('../modules/apiKeys/apiKeys.service');

/**
 * Authenticates a request via either:
 *   - `Authorization: Bearer <JWT>`  — human user (any org they're a member of)
 *   - `Authorization: ApiKey <value>` — machine token, scoped to a single org
 *
 * Attaches:
 *   - `req.auth = { userId, publicId }` for Bearer tokens
 *   - `req.apiKey = { id, organizationId, scopes }` for ApiKey tokens
 *
 * Does NOT leak the reason for rejection (401 only). The scope check happens
 * downstream via `requireScope` on individual routes.
 */
function authenticate() {
  return async function authenticateMiddleware(req, _res, next) {
    const header = req.headers.authorization || '';
    const space = header.indexOf(' ');
    const scheme = space === -1 ? header : header.slice(0, space);
    const value = space === -1 ? '' : header.slice(space + 1).trim();

    if (!scheme || !value) {
      return next(ApiError.unauthorized('Missing or malformed Authorization header'));
    }

    if (scheme === 'Bearer') {
      try {
        const payload = verifyAccessToken(value);
        req.auth = { userId: Number(payload.sub), publicId: payload.pid };
        return next();
      } catch (_error) {
        return next(ApiError.unauthorized('Invalid or expired access token'));
      }
    }

    if (scheme === 'ApiKey') {
      try {
        const resolved = await resolveApiKey(value);
        if (!resolved) {
          return next(ApiError.unauthorized('Invalid or revoked API key'));
        }
        req.apiKey = resolved.apiKey;
        return next();
      } catch (_error) {
        return next(ApiError.unauthorized('Invalid API key'));
      }
    }

    return next(ApiError.unauthorized('Unsupported Authorization scheme'));
  };
}

module.exports = authenticate;
