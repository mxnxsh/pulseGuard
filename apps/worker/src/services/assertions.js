'use strict';

/**
 * Assertion evaluation for Phase 15.
 *
 * Given a check result and a list of assertions, returns an array of
 * failures. Empty array means every assertion passed.
 *
 * Supported types:
 *   - status            numeric,  compared with eq/ne/gt/gte/lt/lte/in_range
 *   - response_time_ms  numeric,  same operators as status
 *   - header            string,   target = header name (case-insensitive lookup);
 *                                 operators: eq/ne/contains/not_contains/matches/not_matches
 *   - json_path         any,      target = dotted path like $.a.b.c or $.a.b[0];
 *                                 numeric comparators when expected parses as number,
 *                                 string comparators otherwise
 *   - body_contains     string on raw response body preview
 *   - body_regex        regex match on raw response body preview (ES regex via RegExp)
 *
 * The evaluator is intentionally tolerant: a malformed assertion produces a
 * failure for that assertion rather than crashing the whole check.
 */

/**
 * @param {{
 *   httpStatus: number|null,
 *   latencyMs: number|null,
 *   responseHeaders: Record<string,string>|null,
 *   responseBodyPreview: string|null,
 * }} checkResult
 * @param {Array<{id?: number, type: string, target?: string|null, operator: string, expected: string}>} assertions
 * @returns {Array<{ id: number|null, type: string, target: string|null, operator: string, expected: string, reason: string }>}
 */
function evaluateAssertions(checkResult, assertions) {
  if (!Array.isArray(assertions) || assertions.length === 0) return [];
  const failed = [];
  for (const a of assertions) {
    try {
      const result = evaluateOne(checkResult, a);
      if (!result.pass) {
        failed.push({
          id: a.id ?? null,
          type: a.type,
          target: a.target ?? null,
          operator: a.operator,
          expected: a.expected,
          reason: result.reason,
        });
      }
    } catch (error) {
      failed.push({
        id: a.id ?? null,
        type: a.type,
        target: a.target ?? null,
        operator: a.operator,
        expected: a.expected,
        reason: `evaluator error: ${error.message}`,
      });
    }
  }
  return failed;
}

function evaluateOne(res, a) {
  switch (a.type) {
    case 'status':
      return compareNumeric(res.httpStatus, a.operator, a.expected, 'status');
    case 'response_time_ms':
      return compareNumeric(res.latencyMs, a.operator, a.expected, 'response_time_ms');
    case 'header':
      return compareHeader(res.responseHeaders, a.target, a.operator, a.expected);
    case 'json_path':
      return compareJsonPath(res.responseBodyPreview, a.target, a.operator, a.expected);
    case 'body_contains':
      return compareString(res.responseBodyPreview || '', a.operator, a.expected);
    case 'body_regex': {
      const body = res.responseBodyPreview || '';
      let rx;
      try {
        rx = new RegExp(a.expected);
      } catch {
        return { pass: false, reason: `invalid regex: ${a.expected}` };
      }
      const matched = rx.test(body);
      if (a.operator === 'matches' || a.operator === 'eq') {
        return matched ? { pass: true } : { pass: false, reason: 'body did not match regex' };
      }
      if (a.operator === 'not_matches' || a.operator === 'ne') {
        return matched ? { pass: false, reason: 'body unexpectedly matched regex' } : { pass: true };
      }
      return { pass: false, reason: `operator ${a.operator} not valid for body_regex` };
    }
    default:
      return { pass: false, reason: `unknown assertion type: ${a.type}` };
  }
}

function compareNumeric(actual, operator, expected, label) {
  if (actual == null) return { pass: false, reason: `${label} was null` };
  if (operator === 'in_range') {
    const [minStr, maxStr] = expected.split(',').map((s) => s.trim());
    const min = Number(minStr);
    const max = Number(maxStr);
    if (!Number.isFinite(min) || !Number.isFinite(max)) {
      return { pass: false, reason: `malformed in_range: ${expected}` };
    }
    return actual >= min && actual <= max
      ? { pass: true }
      : { pass: false, reason: `${label}=${actual} not in [${min}, ${max}]` };
  }
  const exp = Number(expected);
  if (!Number.isFinite(exp)) {
    return { pass: false, reason: `expected not numeric: ${expected}` };
  }
  const ok = cmp(actual, operator, exp);
  return ok
    ? { pass: true }
    : { pass: false, reason: `${label}=${actual} ${operator} ${exp} was false` };
}

function compareHeader(headers, name, operator, expected) {
  const key = (name || '').toLowerCase();
  if (!key) return { pass: false, reason: 'header assertion requires target name' };
  const flat = {};
  for (const [k, v] of Object.entries(headers || {})) flat[k.toLowerCase()] = v;
  const actual = flat[key];
  if (actual == null) return { pass: false, reason: `header ${name} not present` };
  return compareString(String(actual), operator, expected, `header ${name}`);
}

function compareJsonPath(bodyPreview, path, operator, expected) {
  if (!bodyPreview) return { pass: false, reason: 'no response body to parse' };
  let parsed;
  try {
    parsed = JSON.parse(bodyPreview);
  } catch {
    return { pass: false, reason: 'response body is not valid JSON' };
  }
  const value = extractPath(parsed, path);
  if (value === undefined) return { pass: false, reason: `path ${path} not found` };

  // If both actual and expected look numeric, do a numeric compare so
  // `$.count > 10` works intuitively.
  const actualNum = Number(value);
  const expectedNum = Number(expected);
  if (Number.isFinite(actualNum) && Number.isFinite(expectedNum) && typeof value !== 'string') {
    if (operator === 'in_range') {
      return compareNumeric(actualNum, operator, expected, `json ${path}`);
    }
    if (['gt', 'gte', 'lt', 'lte', 'eq', 'ne'].includes(operator)) {
      const ok = cmp(actualNum, operator, expectedNum);
      return ok ? { pass: true } : { pass: false, reason: `json ${path}=${actualNum} ${operator} ${expectedNum}` };
    }
  }
  return compareString(String(value), operator, expected, `json ${path}`);
}

function compareString(actual, operator, expected, label = 'value') {
  switch (operator) {
    case 'eq':
      return actual === expected
        ? { pass: true }
        : { pass: false, reason: `${label} !== ${JSON.stringify(expected)}` };
    case 'ne':
      return actual !== expected
        ? { pass: true }
        : { pass: false, reason: `${label} === ${JSON.stringify(expected)}` };
    case 'contains':
      return actual.includes(expected)
        ? { pass: true }
        : { pass: false, reason: `${label} does not contain ${JSON.stringify(expected)}` };
    case 'not_contains':
      return !actual.includes(expected)
        ? { pass: true }
        : { pass: false, reason: `${label} contains ${JSON.stringify(expected)}` };
    case 'matches': {
      try {
        return new RegExp(expected).test(actual)
          ? { pass: true }
          : { pass: false, reason: `${label} does not match ${expected}` };
      } catch {
        return { pass: false, reason: `invalid regex: ${expected}` };
      }
    }
    case 'not_matches': {
      try {
        return !new RegExp(expected).test(actual)
          ? { pass: true }
          : { pass: false, reason: `${label} matches ${expected}` };
      } catch {
        return { pass: false, reason: `invalid regex: ${expected}` };
      }
    }
    default:
      return { pass: false, reason: `operator ${operator} not valid for strings` };
  }
}

function cmp(actual, operator, expected) {
  switch (operator) {
    case 'eq': return actual === expected;
    case 'ne': return actual !== expected;
    case 'gt': return actual > expected;
    case 'gte': return actual >= expected;
    case 'lt': return actual < expected;
    case 'lte': return actual <= expected;
    default: return false;
  }
}

/**
 * Minimal JSON path. Supports dotted paths and single-level array indexes:
 *   $.a.b.c
 *   $.items[0].id
 *   $.data[2]
 * Does NOT support filters, wildcards, or recursive descent.
 */
function extractPath(obj, path) {
  if (typeof path !== 'string') return undefined;
  const parts = path.replace(/^\$\.?/, '').match(/[^.[\]]+|\[\d+\]/g);
  if (!parts) return obj;
  let cur = obj;
  for (const raw of parts) {
    if (cur == null) return undefined;
    const idx = raw.match(/^\[(\d+)\]$/);
    if (idx) {
      cur = Array.isArray(cur) ? cur[Number(idx[1])] : undefined;
    } else {
      cur = cur[raw];
    }
  }
  return cur;
}

module.exports = { evaluateAssertions, extractPath };
