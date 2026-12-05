'use strict';

const { env } = require('../../config/env');
const ApiError = require('../../utils/ApiError');
const logger = require('../../utils/logger');
const { parseCurl } = require('../../utils/curlParser');
const { parseOpenApi } = require('../../utils/openapiParser');
const { parsePostman } = require('../../utils/postmanParser');
const { create: createMonitor } = require('../monitors/monitors.service');
const { requireProjectInOrg } = require('../projects/projects.service');
const { db } = require('../../db');

/**
 * Bulk-import service.
 *
 * All three importers return a shared `ImportPreview` shape:
 *   { source, info, candidates, warnings, counts: { candidates, duplicates } }
 * so the frontend can render a single review-and-confirm screen regardless of
 * input format.
 *
 * `preview()` is side-effect free (no DB writes). `commit()` performs the
 * actual creation, returning per-row success/failure for the UI's progress
 * table. Monitor quota enforcement reuses the same code path as the single-
 * monitor create endpoint, so the import never bypasses tenant limits.
 */

const SOURCE_CURL = 'curl';
const SOURCE_OPENAPI = 'openapi';
const SOURCE_POSTMAN = 'postman';

function previewFromCurl(raw) {
  const parsed = parseCurl(raw);
  const candidate = {
    name: deriveNameFromUrl(parsed.url, parsed.method),
    method: parsed.method,
    url: parsed.url,
    expectedStatusMin: 200,
    expectedStatusMax: 299,
    requestHeaders: Object.keys(parsed.headers || {}).length > 0 ? parsed.headers : undefined,
    requestBody: parsed.body,
    source: { kind: SOURCE_CURL },
  };
  const secretCandidates = detectSecretHeaders(parsed.headers || {});
  return {
    source: SOURCE_CURL,
    info: { title: candidate.name },
    candidates: [candidate],
    warnings: [],
    secretCandidates,
    counts: { candidates: 1 },
  };
}

function previewFromOpenApi(spec, opts) {
  const { info, candidates, warnings } = parseOpenApi(spec, opts);
  return {
    source: SOURCE_OPENAPI,
    info,
    candidates,
    warnings,
    secretCandidates: [],
    counts: { candidates: candidates.length },
  };
}

function previewFromPostman(raw, opts) {
  const { info, candidates, warnings, secretCandidates } = parsePostman(raw, opts);
  return {
    source: SOURCE_POSTMAN,
    info,
    candidates,
    warnings,
    secretCandidates,
    counts: { candidates: candidates.length },
  };
}

/**
 * Commits a (possibly client-edited) list of candidates into the given
 * project. Each entry independently respects monitor validation and the
 * per-project quota — the service stops importing cleanly if the quota is hit
 * so the caller sees `{ created, failed, remaining }`.
 */
async function commit(organizationId, projectPublicId, userId, candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    throw ApiError.badRequest('candidates must be a non-empty array');
  }
  const project = await requireProjectInOrg(organizationId, projectPublicId);
  const limit = env.MONITOR_MAX_PER_PROJECT;

  const [countRows] = await db.query(
    'SELECT COUNT(*) AS total FROM monitors WHERE project_id = ?',
    [project.id]
  );
  const existing = countRows[0].total;
  const budget = Math.max(0, limit - existing);

  if (budget === 0) {
    throw ApiError.badRequest(`Project monitor limit reached (${limit})`, {
      code: 'MONITOR_QUOTA_EXCEEDED',
    });
  }

  const created = [];
  const failed = [];
  let imported = 0;

  for (const candidate of candidates) {
    if (imported >= budget) {
      failed.push({
        candidate: summarizeCandidate(candidate),
        error: `quota of ${limit} monitors reached; remaining candidates skipped`,
      });
      continue;
    }
    try {
      const monitor = await createMonitor(organizationId, projectPublicId, {
        name: candidate.name,
        url: candidate.url,
        method: candidate.method,
        intervalSeconds: candidate.intervalSeconds ?? 60,
        timeoutMs: candidate.timeoutMs ?? 10_000,
        expectedStatusMin: candidate.expectedStatusMin ?? 200,
        expectedStatusMax: candidate.expectedStatusMax ?? 299,
        requestHeaders: candidate.requestHeaders,
        requestBody: candidate.requestBody,
      });
      created.push({ id: monitor.id, name: monitor.name });
      imported += 1;
    } catch (error) {
      failed.push({
        candidate: summarizeCandidate(candidate),
        error: error?.message || String(error),
        code: error?.options?.code || null,
      });
    }
  }

  logger.info('Bulk import complete', {
    organizationId,
    projectId: project.id,
    userId,
    created: created.length,
    failed: failed.length,
  });

  return {
    created,
    failed,
    counts: {
      requested: candidates.length,
      created: created.length,
      failed: failed.length,
      remaining: Math.max(0, limit - (existing + created.length)),
    },
  };
}

function summarizeCandidate(c) {
  return { name: c?.name, method: c?.method, url: c?.url };
}

/**
 * Picks a reasonable monitor name from a URL + method. Used by the cURL
 * importer which has no explicit name field.
 */
function deriveNameFromUrl(url, method) {
  try {
    const u = new URL(url);
    const path = u.pathname === '/' ? '/root' : u.pathname;
    return `${method} ${u.host}${path}`.slice(0, 160);
  } catch (_error) {
    return `${method} ${url.slice(0, 120)}`;
  }
}

// Common header names that look like secrets. The caller surfaces these in
// the preview so the UI can nudge "store this as a secret?" after import.
const SECRET_HEADER_HINTS = [
  'authorization',
  'x-api-key',
  'api-key',
  'x-auth-token',
  'x-access-token',
  'x-session-token',
  'cookie',
];

function detectSecretHeaders(headers) {
  const out = [];
  for (const [name, value] of Object.entries(headers)) {
    if (SECRET_HEADER_HINTS.includes(name.toLowerCase()) && typeof value === 'string' && value.trim()) {
      out.push({ header: name, preview: value.slice(0, 12) + (value.length > 12 ? '…' : '') });
    }
  }
  return out;
}

module.exports = {
  previewFromCurl,
  previewFromOpenApi,
  previewFromPostman,
  commit,
  SOURCE_CURL,
  SOURCE_OPENAPI,
  SOURCE_POSTMAN,
};
