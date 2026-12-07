'use strict';

const { z } = require('zod');

const listAuditQuerySchema = z.object({
  actorUserId: z.coerce.number().int().positive().optional(),
  resourceType: z.string().trim().min(1).max(80).optional(),
  action: z.string().trim().min(1).max(120).optional(),
  since: z
    .string()
    .refine((s) => !Number.isNaN(new Date(s).valueOf()), 'must be ISO-8601')
    .optional(),
});

module.exports = { listAuditQuerySchema };
