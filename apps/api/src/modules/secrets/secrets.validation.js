'use strict';

const { z } = require('zod');

// Secret names: uppercase letters, digits, underscore, must start with a letter.
// Matches the template syntax ${{secrets.NAME}} we resolve in the checker.
const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;

const createSecretSchema = z.object({
  name: z
    .string()
    .trim()
    .regex(SECRET_NAME, 'name must be UPPER_SNAKE_CASE, start with a letter, ≤64 chars'),
  value: z
    .string()
    .min(1, 'value is required')
    .max(4000, 'value is too large (4000 chars max)'),
  description: z.string().trim().max(255).optional(),
});

const updateSecretSchema = z
  .object({
    value: z
      .string()
      .min(1)
      .max(4000)
      .optional(),
    description: z.string().trim().max(255).optional().nullable(),
  })
  .refine((d) => Object.keys(d).length > 0, {
    message: 'At least one field must be provided',
  });

module.exports = { createSecretSchema, updateSecretSchema, SECRET_NAME };
