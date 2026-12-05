'use strict';

const { z } = require('zod');

const isoDateTime = z.string().refine((s) => !Number.isNaN(new Date(s).valueOf()), {
  message: 'must be a valid ISO-8601 date-time',
});

const createSchema = z
  .object({
    reason: z.string().trim().min(1).max(255),
    startAt: isoDateTime,
    endAt: isoDateTime,
    projectId: z.string().min(1).max(26).optional().nullable(),
    monitorId: z.string().min(1).max(26).optional().nullable(),
  })
  .refine((d) => new Date(d.endAt) > new Date(d.startAt), {
    message: 'endAt must be after startAt',
    path: ['endAt'],
  });

const updateSchema = z
  .object({
    reason: z.string().trim().min(1).max(255).optional(),
    startAt: isoDateTime.optional(),
    endAt: isoDateTime.optional(),
  })
  .refine((d) => Object.keys(d).length > 0, {
    message: 'At least one field must be provided',
  });

module.exports = { createSchema, updateSchema };
