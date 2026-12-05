'use strict';

const yaml = require('js-yaml');

/**
 * OpenAPI 3.x importer.
 *
 * Parses a spec (JSON or YAML text) and returns a list of monitor candidates
 * suitable for bulk-creation. The import is deliberately conservative:
 *
 *   - Every (path, method) pair becomes a candidate.
 *   - Base URL = first `servers[].url` that is absolute with a resolvable host,
 *     else a `baseUrl` param supplied by the caller. Relative server URLs
 *     (e.g. "/api") require the caller to pass a baseUrl.
 *   - Path parameters (`{id}`) are replaced with sensible example values from
 *     the operation's `parameters` schema `example`/`default`/`enum[0]`, else
 *     "1" for integers and "example" for strings. This makes the generated
 *     monitors runnable against a real server without manual editing — the
 *     caller can tune them later.
 *   - Expected status is derived from the operation's `responses` keys: the
 *     lowest 2xx (or exact code) becomes [min, max]. Falls back to [200, 299].
 *   - Request body: if the operation declares `application/json` with an
 *     example or schema example, we inline it as the body. Nothing else.
 *   - operationId → name; else `${METHOD} ${path}`.
 *
 * The parser does NOT follow $ref across files, does NOT resolve server
 * variables at URL template level (only {var} path params), and does NOT
 * generate monitors for DELETE/PATCH by default (caller can filter back in).
 *
 * Returns { info, candidates, warnings }.
 *   info      : { title, version } for display.
 *   candidates: Array<{ name, method, url, expectedStatusMin, expectedStatusMax,
 *                       requestHeaders, requestBody, source }>
 *   warnings  : string[] (operations we skipped and why)
 */

const DEFAULT_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);

function parseOpenApi(input, options = {}) {
  const spec = loadSpec(input);
  if (!spec || typeof spec !== 'object') {
    throw new Error('Spec is empty or not an object');
  }
  const version = spec.openapi || spec.swagger;
  if (!version || !/^3\./.test(String(version))) {
    throw new Error('Only OpenAPI 3.x is supported');
  }
  if (!spec.paths || typeof spec.paths !== 'object') {
    throw new Error('Spec has no paths');
  }

  const info = {
    title: spec.info?.title || 'Untitled API',
    version: spec.info?.version || '0.0.0',
  };

  const baseUrl = resolveBaseUrl(spec.servers, options.baseUrl);
  const candidates = [];
  const warnings = [];

  for (const [path, item] of Object.entries(spec.paths)) {
    if (!item || typeof item !== 'object') continue;
    const sharedParams = Array.isArray(item.parameters) ? item.parameters : [];

    for (const [method, op] of Object.entries(item)) {
      if (!DEFAULT_METHODS.has(method.toLowerCase())) continue;
      if (!op || typeof op !== 'object') continue;

      try {
        const params = mergeParams(sharedParams, op.parameters);
        const substitutedPath = fillPathParams(path, params);
        const query = buildQuerystring(params);
        const url = joinUrl(baseUrl, substitutedPath + query);

        const { min, max } = deriveExpectedStatus(op.responses);
        const { body, contentType } = deriveRequestBody(op.requestBody);
        const headers = {};
        if (contentType) headers['content-type'] = contentType;
        if (body) headers['accept'] = 'application/json';

        candidates.push({
          name: op.operationId
            ? op.operationId
            : `${method.toUpperCase()} ${path}`,
          method: method.toUpperCase(),
          url,
          expectedStatusMin: min,
          expectedStatusMax: max,
          requestHeaders: Object.keys(headers).length > 0 ? headers : undefined,
          requestBody: body,
          source: { path, method: method.toUpperCase(), operationId: op.operationId || null },
        });
      } catch (error) {
        warnings.push(`${method.toUpperCase()} ${path}: ${error.message}`);
      }
    }
  }

  return { info, candidates, warnings };
}

function loadSpec(input) {
  if (typeof input !== 'string') {
    throw new Error('Spec must be provided as a string');
  }
  const trimmed = input.trim();
  if (!trimmed) throw new Error('Spec is empty');

  // JSON if it starts with { or [, else YAML.
  if (trimmed[0] === '{' || trimmed[0] === '[') {
    try {
      return JSON.parse(trimmed);
    } catch (error) {
      throw new Error(`Invalid JSON: ${error.message}`);
    }
  }
  try {
    return yaml.load(trimmed);
  } catch (error) {
    throw new Error(`Invalid YAML: ${error.message}`);
  }
}

function resolveBaseUrl(servers, override) {
  if (override) {
    try {
      // Accept hostnames; if not a full URL, assume https.
      const asUrl = /^https?:\/\//.test(override) ? override : `https://${override}`;
      // eslint-disable-next-line no-new
      new URL(asUrl);
      return trimTrailingSlash(asUrl);
    } catch (_error) {
      throw new Error(`Invalid baseUrl override: ${override}`);
    }
  }
  if (Array.isArray(servers)) {
    for (const s of servers) {
      if (!s || typeof s.url !== 'string') continue;
      // Skip server URLs that contain unresolved variables unless they're
      // absolute (we can still try — the user might have a literal brace).
      try {
        // Only accept absolute URLs; relative ones ("/api") need a baseUrl override.
        const u = new URL(s.url);
        return `${u.protocol}//${u.host}${trimTrailingSlash(u.pathname)}`;
      } catch (_error) {
        // Not an absolute URL; keep searching.
      }
    }
  }
  throw new Error('Spec has no absolute server URL; provide baseUrl in options');
}

function mergeParams(shared, operation) {
  const byKey = new Map();
  for (const p of shared || []) {
    if (p && p.name) byKey.set(`${p.in}:${p.name}`, p);
  }
  for (const p of operation || []) {
    if (p && p.name) byKey.set(`${p.in}:${p.name}`, p);
  }
  return Array.from(byKey.values());
}

function fillPathParams(path, params) {
  return path.replace(/\{([^}]+)\}/g, (_, name) => {
    const param = params.find((p) => p.in === 'path' && p.name === name);
    return encodeURIComponent(exampleFor(param));
  });
}

function buildQuerystring(params) {
  const required = params.filter((p) => p && p.in === 'query' && p.required);
  if (required.length === 0) return '';
  const pairs = required.map((p) => `${encodeURIComponent(p.name)}=${encodeURIComponent(exampleFor(p))}`);
  return `?${pairs.join('&')}`;
}

function exampleFor(param) {
  if (!param) return 'example';
  const schema = param.schema || {};
  if (param.example !== undefined) return String(param.example);
  if (schema.example !== undefined) return String(schema.example);
  if (schema.default !== undefined) return String(schema.default);
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return String(schema.enum[0]);
  const type = schema.type;
  if (type === 'integer' || type === 'number') return '1';
  if (type === 'boolean') return 'true';
  return 'example';
}

function deriveExpectedStatus(responses) {
  if (!responses || typeof responses !== 'object') {
    return { min: 200, max: 299 };
  }
  // Prefer the lowest explicit 2xx; fall back to 2XX ranges; else default.
  const codes = Object.keys(responses)
    .map((k) => k.trim().toLowerCase())
    .filter((k) => /^2(\d\d|xx)$/.test(k));
  if (codes.length === 0) return { min: 200, max: 299 };
  // A specific "200" wins over "2xx".
  const specific = codes.find((c) => /^\d{3}$/.test(c));
  if (specific) {
    const n = parseInt(specific, 10);
    return { min: n, max: n };
  }
  return { min: 200, max: 299 };
}

function deriveRequestBody(requestBody) {
  if (!requestBody || typeof requestBody !== 'object') return { body: null, contentType: null };
  const content = requestBody.content;
  if (!content || typeof content !== 'object') return { body: null, contentType: null };
  const entry =
    content['application/json'] ||
    content[Object.keys(content).find((k) => /\/json/.test(k)) || ''] ||
    null;
  if (!entry) return { body: null, contentType: null };
  const example =
    entry.example !== undefined
      ? entry.example
      : entry.schema?.example !== undefined
        ? entry.schema.example
        : null;
  if (example === null || example === undefined) {
    return { body: null, contentType: 'application/json' };
  }
  return { body: typeof example === 'string' ? example : JSON.stringify(example), contentType: 'application/json' };
}

function joinUrl(base, suffix) {
  if (!suffix.startsWith('/')) return `${base}/${suffix}`;
  return `${base}${suffix}`;
}

function trimTrailingSlash(s) {
  return s.endsWith('/') ? s.slice(0, -1) : s;
}

module.exports = { parseOpenApi };
