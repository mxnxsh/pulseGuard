'use strict';

const { z } = require('zod');

// Scopes are a free-form array of strings; the backend recognises:
//   read                — any read endpoint (same as a viewer)
//   monitors:write      — create/update/pause/resume/run/delete monitors and flows
//   admin               — full access EXCEPT secret value reads and org deletion
//
// This matches the roadmap acceptance test: "An API token can create
// monitors programmatically; cannot read secret values; cannot delete the org."
const scopeEnum = z.enum(['read', 'monitors:write', 'admin']);

const createApiKeySchema = z.object({
  name: z.string().trim().min(1).max(120),
  scopes: z.array(scopeEnum).min(1).max(8),
  // Optional ISO date. null / omitted = never expires.
  expiresAt: z
    .string()
    .refine((s) => !Number.isNaN(new Date(s).valueOf()), 'must be ISO-8601')
    .optional()
    .nullable(),
});

module.exports = { createApiKeySchema, scopeEnum };
