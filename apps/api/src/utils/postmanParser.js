'use strict';

/**
 * Postman Collection v2.1 importer.
 *
 * Walks a collection, flattens its folder tree, and returns one monitor
 * candidate per request. Collection-level `variable` entries and the common
 * `{{var}}` template syntax are substituted when values are known;
 * `{{ENV_VAR}}`-shaped unknowns are surfaced as `secretCandidates` so the UI
 * can prompt the user to store them in the Phase 15 secrets vault.
 *
 * What it supports:
 *   - request.method, request.url (raw or structured with host/path/query)
 *   - request.header (name/value pairs; disabled entries skipped)
 *   - request.body: raw, urlencoded, formdata (first text parts only — files
 *     are not supported in monitors)
 *   - request.auth: basic, bearer, apikey (converted to a header)
 *   - folder nesting (name is concatenated for the monitor name)
 *
 * What it does NOT do:
 *   - execute prerequest/test scripts (Phase 17 flows do that)
 *   - resolve environment files (caller may pass `variables` to inject)
 *   - follow `request.url.query` disabled entries
 *
 * Returns { info, candidates, warnings, secretCandidates }.
 */

const METHOD_WHITELIST = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

function parsePostman(input, options = {}) {
  const collection = parseJson(input);
  if (!collection || typeof collection !== 'object') {
    throw new Error('Collection is empty or not an object');
  }
  if (!collection.info || !collection.item) {
    throw new Error('Not a Postman collection (missing info/item)');
  }

  const vars = mergeVariables(collection.variable, options.variables);
  const info = {
    name: collection.info.name || 'Untitled Collection',
    schema: collection.info.schema || null,
  };

  const candidates = [];
  const warnings = [];
  const secretCandidates = new Set();

  function walk(items, trail) {
    for (const node of items || []) {
      if (!node || typeof node !== 'object') continue;
      if (Array.isArray(node.item)) {
        walk(node.item, [...trail, node.name || 'folder']);
        continue;
      }
      if (!node.request) continue;
      try {
        const candidate = toCandidate(node, trail, vars, secretCandidates);
        candidates.push(candidate);
      } catch (error) {
        warnings.push(`${trail.join(' / ')} / ${node.name || '?'}: ${error.message}`);
      }
    }
  }
  walk(collection.item, []);

  return {
    info,
    candidates,
    warnings,
    secretCandidates: Array.from(secretCandidates),
  };
}

function toCandidate(node, trail, vars, secretCandidates) {
  const req = node.request;
  const rawMethod = (req.method || 'GET').toUpperCase();
  if (!METHOD_WHITELIST.has(rawMethod)) {
    throw new Error(`Unsupported method: ${rawMethod}`);
  }

  const url = resolveUrl(req.url, vars, secretCandidates);
  if (!url) throw new Error('Request has no URL');

  const headers = {};
  for (const h of req.header || []) {
    if (!h || h.disabled) continue;
    if (!h.key) continue;
    headers[h.key.toLowerCase()] = substituteVars(h.value || '', vars, secretCandidates);
  }

  applyAuth(req.auth, headers, vars, secretCandidates);

  const { body, contentType } = resolveBody(req.body, vars, secretCandidates);
  if (body && contentType && !headers['content-type']) {
    headers['content-type'] = contentType;
  }

  const name = [...trail, node.name || `${rawMethod} request`]
    .filter(Boolean)
    .join(' / ');

  return {
    name: truncate(name, 160),
    method: rawMethod,
    url,
    expectedStatusMin: 200,
    expectedStatusMax: 299,
    requestHeaders: Object.keys(headers).length > 0 ? headers : undefined,
    requestBody: body,
    source: { postmanName: node.name || null },
  };
}

function resolveUrl(url, vars, secretCandidates) {
  if (!url) return null;
  if (typeof url === 'string') return substituteVars(url, vars, secretCandidates);
  // Structured form: { raw, host, path, query }.
  if (typeof url.raw === 'string' && url.raw.length > 0) {
    return substituteVars(url.raw, vars, secretCandidates);
  }
  const protocol = url.protocol || 'https';
  const host = Array.isArray(url.host) ? url.host.join('.') : url.host || '';
  const port = url.port ? `:${url.port}` : '';
  const pathStr = Array.isArray(url.path) ? `/${url.path.join('/')}` : url.path || '';
  const query =
    Array.isArray(url.query) && url.query.filter((q) => !q.disabled).length > 0
      ? `?${url.query
          .filter((q) => !q.disabled && q.key)
          .map((q) => `${encodeURIComponent(q.key)}=${encodeURIComponent(q.value || '')}`)
          .join('&')}`
      : '';
  const assembled = `${protocol}://${substituteVars(host, vars, secretCandidates)}${port}${pathStr}${query}`;
  return substituteVars(assembled, vars, secretCandidates);
}

function applyAuth(auth, headers, vars, secretCandidates) {
  if (!auth || !auth.type) return;
  const type = String(auth.type).toLowerCase();
  const entries = auth[type];
  const pick = (name) => {
    if (!Array.isArray(entries)) return '';
    const e = entries.find((x) => x.key === name);
    return e ? substituteVars(String(e.value || ''), vars, secretCandidates) : '';
  };
  if (type === 'basic') {
    const user = pick('username');
    const pass = pick('password');
    if (user) {
      headers['authorization'] = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
    }
  } else if (type === 'bearer') {
    const token = pick('token');
    if (token) headers['authorization'] = `Bearer ${token}`;
  } else if (type === 'apikey') {
    const key = pick('key') || 'x-api-key';
    const value = pick('value');
    const inHeader = (pick('in') || 'header').toLowerCase();
    if (inHeader === 'header' && key) {
      headers[key.toLowerCase()] = value;
    }
    // query-string apikey is left on the URL; already handled by resolveUrl.
  }
}

function resolveBody(body, vars, secretCandidates) {
  if (!body || typeof body !== 'object') return { body: null, contentType: null };
  const mode = body.mode;
  if (mode === 'raw') {
    const raw = substituteVars(body.raw || '', vars, secretCandidates);
    const lang = (body.options?.raw?.language || '').toLowerCase();
    const contentType = lang === 'json' ? 'application/json' : lang === 'xml' ? 'application/xml' : lang === 'html' ? 'text/html' : 'text/plain';
    return { body: raw.length > 0 ? raw : null, contentType };
  }
  if (mode === 'urlencoded') {
    const pairs = (body.urlencoded || [])
      .filter((p) => !p.disabled && p.key)
      .map(
        (p) => `${encodeURIComponent(p.key)}=${encodeURIComponent(substituteVars(p.value || '', vars, secretCandidates))}`
      )
      .join('&');
    return { body: pairs.length > 0 ? pairs : null, contentType: 'application/x-www-form-urlencoded' };
  }
  if (mode === 'formdata') {
    // Only keep text-type parts; file parts are not representable in a monitor.
    const parts = (body.formdata || []).filter(
      (p) => !p.disabled && p.key && (p.type || 'text') === 'text'
    );
    if (parts.length === 0) return { body: null, contentType: null };
    const pairs = parts
      .map(
        (p) => `${encodeURIComponent(p.key)}=${encodeURIComponent(substituteVars(p.value || '', vars, secretCandidates))}`
      )
      .join('&');
    return { body: pairs, contentType: 'application/x-www-form-urlencoded' };
  }
  return { body: null, contentType: null };
}

function substituteVars(str, vars, secretCandidates) {
  return String(str).replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (match, name) => {
    if (vars.has(name)) return vars.get(name);
    // Postman's `{{baseUrl}}` style unknowns are candidates for the secrets
    // store (or just user input). Collect but leave verbatim so the user can
    // decide after import.
    secretCandidates.add(name);
    return match;
  });
}

function mergeVariables(collectionVars, override) {
  const map = new Map();
  for (const v of collectionVars || []) {
    if (v && v.key) map.set(v.key, String(v.value ?? ''));
  }
  if (override && typeof override === 'object') {
    for (const [k, v] of Object.entries(override)) {
      map.set(k, String(v ?? ''));
    }
  }
  return map;
}

function parseJson(input) {
  if (typeof input === 'object') return input;
  if (typeof input !== 'string') throw new Error('Collection must be a string or object');
  try {
    return JSON.parse(input);
  } catch (error) {
    throw new Error(`Invalid JSON: ${error.message}`);
  }
}

function truncate(s, n) {
  if (!s) return '';
  return s.length <= n ? s : `${s.slice(0, n - 1)}…`;
}

module.exports = { parsePostman };
