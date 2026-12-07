'use strict';

const { db } = require('../../db');
const ApiError = require('../../utils/ApiError');

// Role hierarchy for organization membership. Higher number = more privilege.
const ROLE_RANK = {
  viewer: 1,
  engineer: 2,
  admin: 3,
  owner: 4,
};

// Phase 18 — API-key scope → effective role mapping. The order matters: the
// highest scope the key has decides its effective role.
//
// This lets scope checks compose with the existing requireOrgRole middleware:
// a token with 'admin' scope passes requireOrgRole('admin'); a 'read' token
// passes 'viewer' only; etc. Exception: no API key can ever read secret
// values — that path is additionally guarded with requireNotApiKey below.
const SCOPE_RANK = {
  read: 'viewer',
  'monitors:write': 'engineer',
  admin: 'admin',
};

function scopesToRole(scopes) {
  let best = null;
  for (const s of scopes || []) {
    const role = SCOPE_RANK[s];
    if (!role) continue;
    if (!best || ROLE_RANK[role] > ROLE_RANK[best]) best = role;
  }
  return best;
}

async function loadMembership(userId, orgPublicId) {
  const [rows] = await db.query(
    `SELECT o.id AS organization_id, o.public_id AS org_public_id, m.role AS role
     FROM organizations o
     JOIN organization_members m ON m.organization_id = o.id
     WHERE o.public_id = ?
       AND m.user_id = ?
       AND m.status = 'active'
       AND o.status <> 'deleted'
     LIMIT 1`,
    [orgPublicId, userId]
  );
  if (rows.length === 0) return null;
  return {
    organizationId: rows[0].organization_id,
    orgPublicId: rows[0].org_public_id,
    role: rows[0].role,
  };
}

/**
 * Enforces membership for the :orgId route param. Accepts either:
 *   - A Bearer-authenticated user who is an active member of the org, OR
 *   - An ApiKey token whose stored organization_id matches the :orgId org.
 *
 * For an API key, the effective `role` is derived from its scopes via
 * SCOPE_RANK so downstream `requireOrgRole` checks work uniformly.
 *
 * Non-member / wrong-org → 404 (not 403), so org existence isn't leaked.
 */
function requireOrgMembership() {
  return async function requireOrgMembershipMiddleware(req, _res, next) {
    try {
      const orgPublicId = req.params.orgId;

      // API-key path: look up the org by public id and verify the key is scoped
      // to it. Attach a synthetic membership so later role checks work.
      if (req.apiKey) {
        const [rows] = await db.query(
          `SELECT id FROM organizations
           WHERE public_id = ? AND status <> 'deleted'
           LIMIT 1`,
          [orgPublicId]
        );
        if (rows.length === 0 || rows[0].id !== req.apiKey.organizationId) {
          return next(ApiError.notFound('Organization not found'));
        }
        const effectiveRole = scopesToRole(req.apiKey.scopes) || 'viewer';
        req.membership = {
          organizationId: req.apiKey.organizationId,
          orgPublicId,
          role: effectiveRole,
          viaApiKey: true,
        };
        return next();
      }

      // Bearer path.
      if (!req.auth) {
        return next(ApiError.unauthorized('Authentication required'));
      }
      const membership = await loadMembership(req.auth.userId, orgPublicId);
      if (!membership) return next(ApiError.notFound('Organization not found'));
      req.membership = membership;
      return next();
    } catch (error) {
      return next(error);
    }
  };
}

function requireOrgRole(minRole) {
  const required = ROLE_RANK[minRole];
  return function requireOrgRoleMiddleware(req, _res, next) {
    const membership = req.membership;
    if (!membership) {
      return next(ApiError.internal('requireOrgRole used without requireOrgMembership'));
    }
    if ((ROLE_RANK[membership.role] || 0) < required) {
      return next(ApiError.forbidden('Insufficient permissions for this action'));
    }
    return next();
  };
}

/**
 * Hard-stop for actions that must only run under a Bearer-authenticated user
 * (no API-key path). Example: reading secret values via `GET /secrets/:id`
 * would otherwise be reachable by an `admin`-scoped token. Mount AFTER
 * requireOrgMembership.
 */
function requireNotApiKey() {
  return function requireNotApiKeyMiddleware(req, _res, next) {
    if (req.membership?.viaApiKey) {
      return next(ApiError.forbidden('This action is not permitted via API key', {
        code: 'API_KEY_FORBIDDEN',
      }));
    }
    return next();
  };
}

module.exports = {
  loadMembership,
  requireOrgMembership,
  requireOrgRole,
  requireNotApiKey,
  ROLE_RANK,
  SCOPE_RANK,
  scopesToRole,
};
