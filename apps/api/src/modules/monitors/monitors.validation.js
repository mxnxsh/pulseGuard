'use strict';

const { z } = require('zod');
const { env } = require('../../config/env');

const methodEnum = z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

const intervalSchema = z.coerce
  .number()
  .int()
  .min(env.MONITOR_MIN_INTERVAL_SECONDS, `Interval must be at least ${env.MONITOR_MIN_INTERVAL_SECONDS}s`)
  .max(env.MONITOR_MAX_INTERVAL_SECONDS, `Interval must be at most ${env.MONITOR_MAX_INTERVAL_SECONDS}s`);

const timeoutSchema = z.coerce
  .number()
  .int()
  .min(env.MONITOR_MIN_TIMEOUT_MS, `Timeout must be at least ${env.MONITOR_MIN_TIMEOUT_MS}ms`)
  .max(env.MONITOR_MAX_TIMEOUT_MS, `Timeout must be at most ${env.MONITOR_MAX_TIMEOUT_MS}ms`);

const statusCode = z.coerce.number().int().min(100).max(599);

const headersSchema = z.record(z.string().max(128), z.string().max(4096)).optional();

// Phase 15: inline request body. The hard cap matches the MEDIUMTEXT column
// and the MONITOR_MAX_REQUEST_BODY_BYTES env cap so payload-heavy writes get
// rejected consistently at the edge.
const requestBodySchema = z
  .string()
  .max(env.MONITOR_MAX_REQUEST_BODY_BYTES, `Request body too large (max ${env.MONITOR_MAX_REQUEST_BODY_BYTES} bytes)`)
  .optional()
  .nullable();

// Phase 15: assertion shapes. Operator validity per type is enforced by the
// refine() below so bad shapes get a clear message instead of a runtime
// comparator mismatch at check time.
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
const STRING_TYPES = new Set(['header', 'json_path', 'body_contains', 'body_regex']);

const NUMERIC_OPS = new Set(['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in_range']);
const STRING_OPS = new Set([
  'eq',
  'ne',
  'contains',
  'not_contains',
  'matches',
  'not_matches',
]);

const assertionSchema = z
  .object({
    type: assertionTypeEnum,
    target: z.string().trim().max(255).optional().nullable(),
    operator: assertionOperatorEnum,
    expected: z.string().min(1, 'expected is required').max(4096),
  })
  .refine(
    (a) => {
      if (NUMERIC_TYPES.has(a.type)) return NUMERIC_OPS.has(a.operator);
      if (STRING_TYPES.has(a.type)) return STRING_OPS.has(a.operator);
      return false;
    },
    { message: 'operator is not valid for this assertion type', path: ['operator'] }
  )
  .refine(
    (a) => {
      // header + json_path require a target (name / path); others don't.
      if (a.type === 'header' || a.type === 'json_path') {
        return typeof a.target === 'string' && a.target.length > 0;
      }
      return true;
    },
    { message: 'target is required for header and json_path assertions', path: ['target'] }
  )
  .refine(
    (a) => {
      // in_range expects "min,max" numeric pair.
      if (a.operator !== 'in_range') return true;
      const parts = a.expected.split(',').map((x) => x.trim());
      if (parts.length !== 2) return false;
      return parts.every((p) => !Number.isNaN(Number(p)));
    },
    { message: 'in_range expects "min,max" numeric pair', path: ['expected'] }
  );

// Phase 19 — regions. Each entry must be a known region name (letters + digits
// + dash). The service additionally validates that each is in AVAILABLE_REGIONS
// so a tenant can't fabricate a region name that no worker is actually running.
const regionNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, 'region must match [A-Za-z0-9_-]');

const regionsSchema = z.array(regionNameSchema).min(1).max(8).optional().nullable();

const createMonitorSchema = z
  .object({
    name: z.string().trim().min(1, 'Monitor name is required').max(160),
    url: z.string().url('A valid URL is required').max(2048),
    method: methodEnum.default('GET'),
    intervalSeconds: intervalSchema.default(60),
    timeoutMs: timeoutSchema.default(10_000),
    expectedStatusMin: statusCode.default(200),
    expectedStatusMax: statusCode.default(299),
    requestHeaders: headersSchema,
    requestBody: requestBodySchema,
    regions: regionsSchema,
    assertions: z.array(assertionSchema).max(20).optional(),
  })
  .refine((d) => d.expectedStatusMin <= d.expectedStatusMax, {
    message: 'expectedStatusMin must be <= expectedStatusMax',
    path: ['expectedStatusMin'],
  });

const updateMonitorSchema = z
  .object({
    name: z.string().trim().min(1).max(160).optional(),
    url: z.string().url().max(2048).optional(),
    method: methodEnum.optional(),
    intervalSeconds: intervalSchema.optional(),
    timeoutMs: timeoutSchema.optional(),
    expectedStatusMin: statusCode.optional(),
    expectedStatusMax: statusCode.optional(),
    requestHeaders: headersSchema,
    requestBody: requestBodySchema,
    regions: regionsSchema,
    // `assertions: null` means "no change"; `[]` means "clear all"; array means "replace".
    assertions: z.array(assertionSchema).max(20).optional().nullable(),
  })
  .refine((d) => Object.keys(d).length > 0, { message: 'At least one field must be provided' })
  .refine(
    (d) =>
      d.expectedStatusMin === undefined ||
      d.expectedStatusMax === undefined ||
      d.expectedStatusMin <= d.expectedStatusMax,
    { message: 'expectedStatusMin must be <= expectedStatusMax', path: ['expectedStatusMin'] }
  );

const listMonitorsQuerySchema = z.object({
  status: z.enum(['active', 'paused', 'disabled']).optional(),
});

// Phase 16 — bulk pause/resume/delete up to 200 monitors in one call.
const bulkMonitorsSchema = z.object({
  action: z.enum(['pause', 'resume', 'delete']),
  monitorIds: z.array(z.string().min(1).max(26)).min(1).max(200),
});

module.exports = {
  createMonitorSchema,
  updateMonitorSchema,
  listMonitorsQuerySchema,
  bulkMonitorsSchema,
};
