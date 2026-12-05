'use strict';

const { parsePostman } = require('../apps/api/src/utils/postmanParser');

const COLLECTION = {
  info: {
    name: 'Shop API',
    schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
  },
  variable: [
    { key: 'baseUrl', value: 'https://shop.example.com' },
    { key: 'apiVersion', value: 'v1' },
  ],
  item: [
    {
      name: 'Products',
      item: [
        {
          name: 'List products',
          request: {
            method: 'GET',
            header: [{ key: 'Accept', value: 'application/json' }],
            url: {
              raw: '{{baseUrl}}/{{apiVersion}}/products?limit=10',
              host: ['{{baseUrl}}'],
              path: ['{{apiVersion}}', 'products'],
              query: [{ key: 'limit', value: '10' }],
            },
          },
        },
        {
          name: 'Create product',
          request: {
            method: 'POST',
            header: [
              { key: 'Content-Type', value: 'application/json' },
              { key: 'X-Unused', value: 'v', disabled: true },
            ],
            body: {
              mode: 'raw',
              raw: '{"sku":"abc-001","price":19.99}',
              options: { raw: { language: 'json' } },
            },
            url: { raw: '{{baseUrl}}/{{apiVersion}}/products' },
          },
        },
      ],
    },
    {
      name: 'Secured ping',
      request: {
        method: 'GET',
        auth: {
          type: 'bearer',
          bearer: [{ key: 'token', value: '{{AUTH_TOKEN}}' }],
        },
        url: { raw: '{{baseUrl}}/secure/ping' },
      },
    },
  ],
};

describe('Phase 16 — Postman parser', () => {
  test('flattens folders and substitutes collection variables', () => {
    const { info, candidates, warnings, secretCandidates } = parsePostman(COLLECTION);
    expect(info.name).toBe('Shop API');
    expect(warnings).toEqual([]);
    expect(candidates).toHaveLength(3);

    const list = candidates.find((c) => c.name.includes('List products'));
    expect(list.url).toBe('https://shop.example.com/v1/products?limit=10');
    expect(list.method).toBe('GET');
    expect(list.requestHeaders.accept).toBe('application/json');

    const create = candidates.find((c) => c.name.includes('Create product'));
    expect(create.method).toBe('POST');
    expect(create.url).toBe('https://shop.example.com/v1/products');
    expect(create.requestHeaders['content-type']).toBe('application/json');
    expect(create.requestBody).toBe('{"sku":"abc-001","price":19.99}');

    // AUTH_TOKEN was never resolved -> surfaced as a secret candidate.
    expect(secretCandidates).toContain('AUTH_TOKEN');
  });

  test('bearer auth becomes Authorization header', () => {
    const { candidates } = parsePostman(COLLECTION, { variables: { AUTH_TOKEN: 'tok-123' } });
    const secure = candidates.find((c) => c.name === 'Secured ping');
    expect(secure.requestHeaders.authorization).toBe('Bearer tok-123');
  });

  test('accepts string input (JSON)', () => {
    const str = JSON.stringify(COLLECTION);
    const { candidates } = parsePostman(str);
    expect(candidates.length).toBe(3);
  });

  test('skips disabled headers', () => {
    const { candidates } = parsePostman(COLLECTION);
    const create = candidates.find((c) => c.name.includes('Create product'));
    expect(create.requestHeaders['x-unused']).toBeUndefined();
  });

  test('rejects malformed collection', () => {
    expect(() => parsePostman({ nope: true })).toThrow(/Not a Postman collection/);
  });

  test('ignores form-data file parts, keeps text parts', () => {
    const coll = {
      info: { name: 'c' },
      item: [
        {
          name: 'r',
          request: {
            method: 'POST',
            url: { raw: 'https://x.y/upload' },
            body: {
              mode: 'formdata',
              formdata: [
                { key: 'name', value: 'a', type: 'text' },
                { key: 'file', src: '/tmp/x', type: 'file' },
              ],
            },
          },
        },
      ],
    };
    const { candidates } = parsePostman(coll);
    expect(candidates[0].requestBody).toBe('name=a');
    expect(candidates[0].requestHeaders['content-type']).toBe('application/x-www-form-urlencoded');
  });
});
