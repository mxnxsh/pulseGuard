'use strict';

const { z } = require('zod');

/**
 * Per-type config schemas. The service layer stores the raw object in the
 * `config_encrypted` JSON column (future enhancement: encrypt-at-rest); the
 * read API redacts sensitive fields.
 *
 * - email  : { to }
 * - slack  : { webhookUrl }                      Slack incoming webhook endpoint
 * - webhook: { url, hmacSecret?, hmacHeader? }   Generic HTTP POST with signature
 */

const emailConfigSchema = z.object({
  to: z.string().email().max(254),
});

// Slack incoming webhooks are always under hooks.slack.com/services/... We
// accept any https URL because custom proxies exist, but require https to
// avoid cleartext credentials in transit.
const slackConfigSchema = z.object({
  webhookUrl: z
    .string()
    .url()
    .max(2048)
    .refine((v) => v.startsWith('https://'), 'webhookUrl must be https'),
});

const webhookConfigSchema = z.object({
  url: z
    .string()
    .url()
    .max(2048)
    .refine((v) => v.startsWith('https://') || v.startsWith('http://'), 'url must be http(s)'),
  // Optional HMAC-SHA256 signing secret. Caller stores the raw secret; the
  // dispatcher derives a per-request signature `sha256=<hex>` from it.
  hmacSecret: z.string().min(16).max(256).optional(),
  // Custom header name for the signature. Defaults to X-PulseGuard-Signature.
  hmacHeader: z
    .string()
    .trim()
    .max(128)
    .regex(/^[A-Za-z0-9-]+$/, 'hmacHeader must be a valid header name')
    .optional(),
});

/**
 * Builds a discriminated-union validator. Zod's native discriminatedUnion
 * requires the discriminator on the top-level object, so we do a manual
 * switch via refine/passthrough for better error messages.
 */
const typeEnum = z.enum(['email', 'slack', 'webhook']);

function configForType(type) {
  if (type === 'email') return emailConfigSchema;
  if (type === 'slack') return slackConfigSchema;
  if (type === 'webhook') return webhookConfigSchema;
  return null;
}

const createChannelSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    type: typeEnum.default('email'),
    // Validated below in superRefine using the chosen type.
    config: z.record(z.unknown()),
    enabled: z.boolean().default(true),
  })
  .superRefine((data, ctx) => {
    const schema = configForType(data.type);
    if (!schema) return;
    const result = schema.safeParse(data.config);
    if (!result.success) {
      for (const issue of result.error.issues) {
        ctx.addIssue({ ...issue, path: ['config', ...issue.path] });
      }
      return;
    }
    // Re-apply the parsed (default-filled) config so downstream code gets the
    // normalized object (e.g., optional fields present as undefined).
    data.config = result.data;
  });

const updateChannelSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    // We require the full config block on update (per type) to avoid merging
    // ambiguity with the existing stored JSON. Caller must know the type.
    type: typeEnum.optional(),
    config: z.record(z.unknown()).optional(),
    enabled: z.boolean().optional(),
  })
  .refine((d) => Object.keys(d).length > 0, {
    message: 'At least one field must be provided',
  })
  .superRefine((data, ctx) => {
    if (!data.config) return;
    // On update the type isn't always supplied; the service re-fetches the
    // existing row to find the type so it passes it into revalidation. Here we
    // can only validate whichever type the caller named.
    if (!data.type) return;
    const schema = configForType(data.type);
    if (!schema) return;
    const result = schema.safeParse(data.config);
    if (!result.success) {
      for (const issue of result.error.issues) {
        ctx.addIssue({ ...issue, path: ['config', ...issue.path] });
      }
      return;
    }
    data.config = result.data;
  });

module.exports = {
  createChannelSchema,
  updateChannelSchema,
  emailConfigSchema,
  slackConfigSchema,
  webhookConfigSchema,
  configForType,
};
