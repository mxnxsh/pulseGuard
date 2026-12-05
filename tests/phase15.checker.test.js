'use strict';

const http = require('http');
const { runCheck } = require('../apps/worker/src/services/httpChecker');

/**
 * Phase 15 checker upgrades: request body send, response capture.
 *
 * Runs with MONITOR_ALLOW_PRIVATE_TARGETS=true (set by the main test config)
 * so we can talk to 127.0.0.1. Dedicated SSRF-blocking tests live in the
 * separate ssrf pass.
 */

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, port, url: `http://127.0.0.1:${port}` });
    });
  });
}

describe('Phase 15 — checker sends request body', () => {
  let ctx;
  afterEach(() => {
    if (ctx) ctx.server.close();
    ctx = null;
  });

  test('POST monitor forwards the request body to the server', async () => {
    const received = { method: null, headers: null, body: '' };
    ctx = await startServer((req, res) => {
      received.method = req.method;
      received.headers = req.headers;
      req.on('data', (chunk) => {
        received.body += chunk.toString('utf8');
      });
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ echoedBody: received.body }));
      });
    });

    const result = await runCheck({
      url: ctx.url,
      method: 'POST',
      timeoutMs: 2000,
      expectedStatusMin: 200,
      expectedStatusMax: 299,
      requestHeaders: { 'content-type': 'application/json' },
      requestBody: '{"payload":"abc123"}',
    });

    expect(result.status).toBe('success');
    expect(received.method).toBe('POST');
    expect(received.body).toBe('{"payload":"abc123"}');
    expect(received.headers['content-type']).toBe('application/json');
  });

  test('PUT/PATCH/DELETE methods are accepted', async () => {
    const seen = [];
    ctx = await startServer((req, res) => {
      seen.push(req.method);
      res.writeHead(200);
      res.end();
    });

    for (const method of ['PUT', 'PATCH', 'DELETE']) {
      // eslint-disable-next-line no-await-in-loop
      const result = await runCheck({
        url: ctx.url,
        method,
        timeoutMs: 2000,
        expectedStatusMin: 200,
        expectedStatusMax: 299,
      });
      expect(result.status).toBe('success');
    }
    expect(seen).toEqual(['PUT', 'PATCH', 'DELETE']);
  });
});

describe('Phase 15 — checker captures response', () => {
  let ctx;
  afterEach(() => {
    if (ctx) ctx.server.close();
    ctx = null;
  });

  test('response headers, body preview, and size are captured', async () => {
    const body = JSON.stringify({ hello: 'world', items: Array.from({ length: 5 }, (_, i) => i) });
    ctx = await startServer((_req, res) => {
      res.writeHead(200, {
        'content-type': 'application/json',
        'x-custom': 'yes',
      });
      res.end(body);
    });

    const result = await runCheck({
      url: ctx.url,
      method: 'GET',
      timeoutMs: 2000,
      expectedStatusMin: 200,
      expectedStatusMax: 299,
    });

    expect(result.status).toBe('success');
    expect(result.responseHeaders).toBeDefined();
    expect(result.responseHeaders['content-type']).toBe('application/json');
    expect(result.responseHeaders['x-custom']).toBe('yes');
    expect(result.responseBodyPreview).toBe(body);
    expect(result.responseSizeBytes).toBe(Buffer.byteLength(body));
  });

  test('response body preview is truncated when the server returns more than CHECK_BODY_PREVIEW_BYTES', async () => {
    // We don't rebuild env; just send something large enough to exceed the default.
    const giant = 'A'.repeat(30_000); // default preview is 16384
    ctx = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(giant);
    });

    const result = await runCheck({
      url: ctx.url,
      method: 'GET',
      timeoutMs: 2000,
      expectedStatusMin: 200,
      expectedStatusMax: 299,
    });

    expect(result.status).toBe('success');
    // Total size records the full body.
    expect(result.responseSizeBytes).toBe(30_000);
    // Preview is capped to the configured byte count.
    expect(result.responseBodyPreview.length).toBeLessThanOrEqual(16_384);
  });
});
