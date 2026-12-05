'use strict';

const { z } = require('zod');

// Preview request: pick one of the three source bodies.
const previewSchema = z
  .object({
    source: z.enum(['curl', 'openapi', 'postman']),
    content: z.string().min(1, 'content is required').max(5_000_000),
    baseUrl: z.string().url().max(2048).optional(),
  })
  .refine((d) => d.source !== 'openapi' || d.content.length > 0, {
    message: 'content is required',
    path: ['content'],
  });

// Commit: accept candidates with full monitor-shaped data. We re-use the
// monitor validation inside the service via createMonitor so this is a loose
// outer shape — the real validation happens on the write.
const commitCandidateSchema = z
  .object({
    name: z.string().trim().min(1).max(160),
    url: z.string().url().max(2048),
    method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']),
    intervalSeconds: z.coerce.number().int().positive().optional(),
    timeoutMs: z.coerce.number().int().positive().optional(),
    expectedStatusMin: z.coerce.number().int().min(100).max(599).optional(),
    expectedStatusMax: z.coerce.number().int().min(100).max(599).optional(),
    requestHeaders: z.record(z.string(), z.string()).optional(),
    requestBody: z.string().optional().nullable(),
  })
  .passthrough();

const commitSchema = z.object({
  candidates: z.array(commitCandidateSchema).min(1).max(500),
});

module.exports = { previewSchema, commitSchema };
