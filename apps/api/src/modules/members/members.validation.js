'use strict';

const { z } = require('zod');

const ROLE_ENUM = z.enum(['viewer', 'engineer', 'admin', 'owner']);

// Owner demotion is only allowed to another owner; the API enforces this
// in the service layer, not in validation (so we keep role as a plain enum
// and give a clear error message).
const inviteSchema = z.object({
  email: z.string().email().max(254),
  // Default new members to engineer — owners/admins must explicitly elevate.
  role: ROLE_ENUM.default('engineer'),
});

const updateMemberSchema = z.object({
  role: ROLE_ENUM,
});

const acceptInviteSchema = z.object({
  token: z.string().min(1).max(512),
  // Required when the invitee doesn't yet have an account. Validated but
  // optional — the service decides whether it needs these.
  password: z.string().min(8).max(128).optional(),
  fullName: z.string().trim().min(1).max(160).optional(),
});

module.exports = { inviteSchema, updateMemberSchema, acceptInviteSchema, ROLE_ENUM };
