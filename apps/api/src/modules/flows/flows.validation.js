'use strict';

const { z } = require('zod');
const { env } = require('../../config/env');

const methodEnum = z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

const intervalSchema = z.coerce
  .number()
  .int()
  .min(env.MONITOR_MIN_INTERVAL_SECONDS)
  .max(env.MONITOR_MAX_INTERVAL_SECONDS);

const timeoutSchema = z.coerce
  .number()
  .int()
  .min(env.MONITOR_MIN_TIMEOUT_MS)
  .max(env.MONITOR_MAX_TIMEOUT_MS);

const statusCode = z.coerce.number().int().min(100).max(599);
const headersSchema = z.record(z.string().max(128), z.string().max(4096)).optional();

const requestBodySchema = z
  .string()
  .max(env.MONITOR_MAX_REQUEST_BODY_BYTES)
  .optional()
  .nullable();

// Phase 17 — per-step assertion (same shape as monitor assertions, validated identically).
const assertionTypeEnum = z.enum([
  'status',
  'response_time_ms',
  'header',
  'json_path',
  'body_contains',
  'body_regex',
]);
const assertionOperatorEnum = z.enum([
  'eq',
  'ne',
  'gt',
  'gte',
  'lt',
  'lte',
  'contains',
  'not_contains',
  'matches',
  'not_matches',
  'in_range',
]);

const NUMERIC_TYPES = new Set(['status', 'response_time_ms']);
const NUMERIC_OPS = new Set(['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in_range']);
const STRING_OPS = new Set(['eq', 'ne', 'contains', 'not_contains', 'matches', 'not_matches']);

const assertionSchema = z
  .object({
    type: assertionTypeEnum,
    target: z.string().trim().max(255).optional().nullable(),
    operator: assertionOperatorEnum,
    expected: z.string().min(1).max(4096),
  })
  .refine(
    (a) => (NUMERIC_TYPES.has(a.type) ? NUMERIC_OPS.has(a.operator) : STRING_OPS.has(a.operator)),
    { message: 'operator is not valid for this assertion type', path: ['operator'] }
  );

// Phase 17 — variable extraction descriptor.
//   { source: 'body'|'header', path: '$.data.id' | 'x-trace-id', tainted?: bool }
const extractVarSchema = z.object({
  source: z.enum(['body', 'header']),
  // body: JSON path (dotted, with optional [N]). header: raw header name (case-insensitive).
  path: z.string().min(1).max(255),
  // Caller may mark the extracted value as tainted (acts like a secret).
  tainted: z.boolean().optional(),
});

const extractVarsSchema = z
  .record(
    z
      .string()
      .regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/, 'variable name must be identifier-shaped'),
    extractVarSchema
  )
  .optional()
  .nullable();

// Phase 17 — a single step inside a flow.
const stepSchema = z
  .object({
    name: z.string().trim().min(1).max(160),
    method: methodEnum.default('GET'),
    url: z.string().min(1).max(2048), // may contain ${{ ... }} templates — URL-validated at substitute-time
    requestHeaders: headersSchema,
    requestBody: requestBodySchema,
    expectedStatusMin: statusCode.default(200),
    expectedStatusMax: statusCode.default(299),
    preScript: z.string().max(65_536).optional().nullable(),
    extractVars: extractVarsSchema,
    assertions: z.array(assertionSchema).max(20).optional(),
  })
  .refine((d) => d.expectedStatusMin <= d.expectedStatusMax, {
    message: 'expectedStatusMin must be <= expectedStatusMax',
    path: ['expectedStatusMin'],
  });

const createFlowSchema = z.object({
  name: z.string().trim().min(1).max(160),
  intervalSeconds: intervalSchema.default(300),
  timeoutMs: timeoutSchema.default(30_000),
  steps: z.array(stepSchema).min(1).max(25),
});

const updateFlowSchema = z
  .object({
    name: z.string().trim().min(1).max(160).optional(),
    intervalSeconds: intervalSchema.optional(),
    timeoutMs: timeoutSchema.optional(),
    // null = unchanged, array = replace wholesale.
    steps: z.array(stepSchema).min(1).max(25).optional().nullable(),
  })
  .refine((d) => Object.keys(d).length > 0, { message: 'At least one field must be provided' });

const listFlowsQuerySchema = z.object({
  status: z.enum(['active', 'paused', 'disabled']).optional(),
});

module.exports = {
  createFlowSchema,
  updateFlowSchema,
  listFlowsQuerySchema,
  stepSchema,
  assertionSchema,
};
