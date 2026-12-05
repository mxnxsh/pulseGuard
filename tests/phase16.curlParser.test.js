'use strict';

const { parseCurl, tokenize } = require('../apps/api/src/utils/curlParser');

describe('Phase 16 — cURL tokenizer', () => {
  test('splits unquoted whitespace', () => {
    expect(tokenize('curl -X GET https://example.com')).toEqual([
      'curl',
      '-X',
      'GET',
      'https://example.com',
    ]);
  });

  test('preserves single-quoted content verbatim', () => {
    expect(tokenize("curl -H 'X-Trace: abc def' https://x.y")).toEqual([
      'curl',
      '-H',
      'X-Trace: abc def',
      'https://x.y',
    ]);
  });

  test('handles double-quoted content with escapes', () => {
    expect(tokenize('curl -H "X-Trace: \\"nested\\""')).toEqual([
      'curl',
      '-H',
      'X-Trace: "nested"',
    ]);
  });

  test('throws on unterminated quote', () => {
    expect(() => tokenize("curl 'bad")).toThrow(/Unterminated single quote/);
  });
});

describe('Phase 16 — parseCurl', () => {
  test('basic GET', () => {
    const out = parseCurl('curl https://api.example.com/v1/health');
    expect(out).toEqual({
      method: 'GET',
      url: 'https://api.example.com/v1/health',
      headers: {},
      body: null,
    });
  });

  test('GET with headers and -X', () => {
    const out = parseCurl(
      "curl -X GET -H 'Authorization: Bearer abc' -H 'Accept: application/json' https://api.example.com/v1/me"
    );
    expect(out.method).toBe('GET');
    expect(out.url).toBe('https://api.example.com/v1/me');
    expect(out.headers.authorization).toBe('Bearer abc');
    expect(out.headers.accept).toBe('application/json');
  });

  test('POST with JSON body infers method and content-type', () => {
    const out = parseCurl(
      `curl -X POST https://api.example.com/v1/orders \\
  -H 'Content-Type: application/json' \\
  -d '{"name":"widget","qty":3}'`
    );
    expect(out.method).toBe('POST');
    expect(out.url).toBe('https://api.example.com/v1/orders');
    expect(out.headers['content-type']).toBe('application/json');
    expect(out.body).toBe('{"name":"widget","qty":3}');
  });

  test('infers POST when body is present with no -X', () => {
    const out = parseCurl("curl https://x.y -d 'hello=world'");
    expect(out.method).toBe('POST');
    expect(out.body).toBe('hello=world');
  });

  test('--json shortcut sets content-type and accept', () => {
    const out = parseCurl(`curl --json '{"a":1}' https://x.y`);
    expect(out.method).toBe('POST');
    expect(out.headers['content-type']).toBe('application/json');
    expect(out.headers.accept).toBe('application/json');
    expect(out.body).toBe('{"a":1}');
  });

  test('-u username:password produces Basic auth header', () => {
    const out = parseCurl('curl -u alice:s3cret https://api.example.com/v1/me');
    expect(out.headers.authorization).toBe(
      `Basic ${Buffer.from('alice:s3cret').toString('base64')}`
    );
  });

  test('--data-urlencode encodes values', () => {
    const out = parseCurl(
      "curl -X POST https://x.y --data-urlencode 'q=hello world' --data-urlencode 'lang=en'"
    );
    expect(out.headers['content-type']).toBe('application/x-www-form-urlencoded');
    expect(out.body).toBe('q=hello%20world&lang=en');
  });

  test('windows-style caret continuation', () => {
    const out = parseCurl('curl -X POST https://x.y ^\n  -H "X-A: 1"');
    expect(out.method).toBe('POST');
    expect(out.url).toBe('https://x.y');
    expect(out.headers['x-a']).toBe('1');
  });

  test('throws on empty input', () => {
    expect(() => parseCurl('   ')).toThrow(/empty/);
  });

  test('throws when no URL found', () => {
    expect(() => parseCurl("curl -X POST -H 'x: 1'")).toThrow(/No URL/);
  });

  test('crypto-signed fintech-style request round-trip', () => {
    // Mirrors the real-world example from the user's conversation: bearer
    // token + api-key header + encrypted JSON body.
    const curl = `curl -X POST 'https://api-dev.valuenable.in/core/GetAllCompany' \\
  -H 'Content-Type: application/json' \\
  -H 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig' \\
  -H 'api-key: pk_test_abc123' \\
  -d '{"payload":"eyJhbGciOiJSU0EtT0FFUCJ9.encrypted"}'`;
    const out = parseCurl(curl);
    expect(out.method).toBe('POST');
    expect(out.url).toBe('https://api-dev.valuenable.in/core/GetAllCompany');
    expect(out.headers.authorization).toBe('Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig');
    expect(out.headers['api-key']).toBe('pk_test_abc123');
    expect(out.body).toBe('{"payload":"eyJhbGciOiJSU0EtT0FFUCJ9.encrypted"}');
  });

  test('tolerates leading whitespace and missing "curl" prefix', () => {
    const out = parseCurl("  -X GET 'https://example.com/health'");
    expect(out.method).toBe('GET');
    expect(out.url).toBe('https://example.com/health');
  });
});
