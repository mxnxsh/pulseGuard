'use strict';

const { parseOpenApi } = require('../apps/api/src/utils/openapiParser');

const SPEC_YAML = `
openapi: 3.0.3
info:
  title: Widget API
  version: 1.0.0
servers:
  - url: https://api.widgets.example.com/v1
paths:
  /widgets:
    get:
      operationId: listWidgets
      responses:
        '200':
          description: ok
    post:
      operationId: createWidget
      requestBody:
        content:
          application/json:
            example:
              name: new widget
              qty: 1
      responses:
        '201':
          description: created
  /widgets/{id}:
    parameters:
      - name: id
        in: path
        required: true
        schema:
          type: integer
          example: 42
    get:
      operationId: getWidget
      responses:
        '200':
          description: ok
    delete:
      operationId: deleteWidget
      responses:
        '204':
          description: deleted
  /search:
    get:
      operationId: search
      parameters:
        - name: q
          in: query
          required: true
          schema:
            type: string
            example: foo
      responses:
        '200':
          description: ok
`;

describe('Phase 16 — OpenAPI parser', () => {
  test('parses YAML spec and generates candidates per operation', () => {
    const { info, candidates, warnings } = parseOpenApi(SPEC_YAML);
    expect(info.title).toBe('Widget API');
    expect(warnings).toEqual([]);
    expect(candidates).toHaveLength(5);

    const list = candidates.find((c) => c.name === 'listWidgets');
    expect(list.method).toBe('GET');
    expect(list.url).toBe('https://api.widgets.example.com/v1/widgets');
    expect(list.expectedStatusMin).toBe(200);
    expect(list.expectedStatusMax).toBe(200);
  });

  test('substitutes path parameters with examples', () => {
    const { candidates } = parseOpenApi(SPEC_YAML);
    const byId = candidates.find((c) => c.name === 'getWidget');
    expect(byId.url).toBe('https://api.widgets.example.com/v1/widgets/42');
  });

  test('inlines request body example for POST', () => {
    const { candidates } = parseOpenApi(SPEC_YAML);
    const post = candidates.find((c) => c.name === 'createWidget');
    expect(post.requestHeaders['content-type']).toBe('application/json');
    const parsed = JSON.parse(post.requestBody);
    expect(parsed).toEqual({ name: 'new widget', qty: 1 });
    expect(post.expectedStatusMin).toBe(201);
    expect(post.expectedStatusMax).toBe(201);
  });

  test('appends required query string parameters', () => {
    const { candidates } = parseOpenApi(SPEC_YAML);
    const search = candidates.find((c) => c.name === 'search');
    expect(search.url).toContain('/search?q=foo');
  });

  test('accepts JSON input', () => {
    const json = JSON.stringify({
      openapi: '3.0.0',
      info: { title: 'J', version: '1' },
      servers: [{ url: 'https://j.example.com' }],
      paths: { '/ping': { get: { responses: { 200: { description: 'ok' } } } } },
    });
    const { candidates } = parseOpenApi(json);
    expect(candidates).toHaveLength(1);
    expect(candidates[0].url).toBe('https://j.example.com/ping');
  });

  test('rejects swagger 2.0', () => {
    expect(() =>
      parseOpenApi(JSON.stringify({ swagger: '2.0', info: { title: 'x' }, paths: {} }))
    ).toThrow(/OpenAPI 3/);
  });

  test('throws when no absolute server url and no baseUrl override', () => {
    const relative = `
openapi: 3.0.0
info:
  title: X
  version: 1
servers:
  - url: /api
paths:
  /x:
    get:
      responses:
        '200':
          description: ok
`;
    expect(() => parseOpenApi(relative)).toThrow(/absolute server/);
  });

  test('baseUrl override applies when servers are relative', () => {
    const relative = `
openapi: 3.0.0
info:
  title: X
  version: 1
servers:
  - url: /api
paths:
  /x:
    get:
      responses:
        '200':
          description: ok
`;
    const { candidates } = parseOpenApi(relative, { baseUrl: 'https://overridden.example.com' });
    expect(candidates[0].url).toBe('https://overridden.example.com/x');
  });
});
