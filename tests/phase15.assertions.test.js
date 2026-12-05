'use strict';

const { evaluateAssertions, extractPath } = require('../apps/worker/src/services/assertions');

describe('Phase 15 — JSON path extractor', () => {
  const obj = { data: { user: { name: 'Alice', age: 30 } }, items: [{ id: 1 }, { id: 2 }] };
  test('dotted path', () => {
    expect(extractPath(obj, '$.data.user.name')).toBe('Alice');
  });
  test('numeric field', () => {
    expect(extractPath(obj, '$.data.user.age')).toBe(30);
  });
  test('array index', () => {
    expect(extractPath(obj, '$.items[0].id')).toBe(1);
    expect(extractPath(obj, '$.items[1].id')).toBe(2);
  });
  test('missing path returns undefined', () => {
    expect(extractPath(obj, '$.nope.notthere')).toBeUndefined();
  });
  test('tolerates leading dot', () => {
    expect(extractPath(obj, 'data.user.name')).toBe('Alice');
  });
});

describe('Phase 15 — assertion evaluator', () => {
  const okResult = {
    httpStatus: 200,
    latencyMs: 142,
    responseHeaders: { 'content-type': 'application/json', 'x-trace-id': 'abc-123' },
    responseBodyPreview: JSON.stringify({ status: 'ok', count: 42, items: [{ id: 1 }, { id: 2 }] }),
  };

  test('passes when all assertions are satisfied', () => {
    const fails = evaluateAssertions(okResult, [
      { type: 'status', operator: 'eq', expected: '200' },
      { type: 'response_time_ms', operator: 'lt', expected: '500' },
      { type: 'header', target: 'content-type', operator: 'contains', expected: 'json' },
      { type: 'json_path', target: '$.status', operator: 'eq', expected: 'ok' },
      { type: 'json_path', target: '$.count', operator: 'gt', expected: '10' },
      { type: 'body_contains', operator: 'contains', expected: '"status":"ok"' },
    ]);
    expect(fails).toHaveLength(0);
  });

  test('response-time SLO failure (success HTTP, slow latency)', () => {
    const slow = { ...okResult, latencyMs: 700 };
    const fails = evaluateAssertions(slow, [
      { type: 'response_time_ms', operator: 'lte', expected: '500' },
    ]);
    expect(fails).toHaveLength(1);
    expect(fails[0].reason).toMatch(/700.*500/);
  });

  test('json_path on a value that moved', () => {
    const bad = { ...okResult, responseBodyPreview: JSON.stringify({ status: 'degraded' }) };
    const fails = evaluateAssertions(bad, [
      { type: 'json_path', target: '$.status', operator: 'eq', expected: 'ok' },
    ]);
    expect(fails).toHaveLength(1);
  });

  test('in_range operator on status', () => {
    const fails = evaluateAssertions({ httpStatus: 201, latencyMs: 10 }, [
      { type: 'status', operator: 'in_range', expected: '200,299' },
    ]);
    expect(fails).toHaveLength(0);

    const out = evaluateAssertions({ httpStatus: 500, latencyMs: 10 }, [
      { type: 'status', operator: 'in_range', expected: '200,299' },
    ]);
    expect(out).toHaveLength(1);
  });

  test('header match is case-insensitive on name', () => {
    const fails = evaluateAssertions(okResult, [
      { type: 'header', target: 'Content-Type', operator: 'contains', expected: 'json' },
    ]);
    expect(fails).toHaveLength(0);
  });

  test('body_regex matches and not_matches', () => {
    expect(
      evaluateAssertions(okResult, [{ type: 'body_regex', operator: 'matches', expected: '"ok"' }])
    ).toHaveLength(0);
    expect(
      evaluateAssertions(okResult, [{ type: 'body_regex', operator: 'not_matches', expected: '"ok"' }])
    ).toHaveLength(1);
  });

  test('malformed assertion does not crash the whole batch', () => {
    const fails = evaluateAssertions(okResult, [
      { type: 'status', operator: 'eq', expected: '200' }, // OK
      { type: 'body_regex', operator: 'matches', expected: '[invalid regex' }, // bad
      { type: 'header', target: 'content-type', operator: 'contains', expected: 'json' }, // OK
    ]);
    expect(fails).toHaveLength(1);
    expect(fails[0].type).toBe('body_regex');
  });
});
