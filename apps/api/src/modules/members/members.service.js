'use strict';

const crypto = require('node:crypto');
const { db, withTransaction } = require('../../db');
const ApiError = require('../../utils/ApiError');
const logger = require('../../utils/logger');
const { paginated } = require('../../utils/pagination');
const { hashPassword } = require('../auth/password');
const { ROLE_RANK } = require('../authz/authz');

/**
 * Member management + invites.
 *
 * Invite lifecycle:
 *   1. Admin+ POSTs `{ email, role }` to /members/invites.
 *   2. We insert an `organization_members` row with `status='invited'`,
 *      `user_id=NULL`, `invited_email`, and a hashed token. The raw token is
 *      returned ONCE and embedded in the invite email link.
 *   3. Invitee posts the raw token to /auth/accept-invite. If no user exists
 *      with that email, we create one (password + fullName required). Then
 *      we bind the membership row: set user_id, clear invited_email + token
 *      hash, set status='active'.
 *   4. Token TTL is INVITE_TTL_HOURS (default 72). Expired tokens are
 *      rejected; the admin can re-invite which deletes the stale row first.
 *
 * Role demotion:
 *   Only an owner may demote another owner. Any admin+ may change engineer
 *   or viewer roles. The last remaining owner cannot be demoted or removed —
 *   the service rejects both at the edge so the UI never produces an
 *   "ownerless org".
 */

const INVITE_TTL_HOURS = 72;

function toPublicMember(row) {
  return {
    userId: row.user_public_id || null,
    email: row.email || row.invited_email,
    fullName: row.full_name || null,
    role: row.role,
    status: row.status, // 'active' | 'invited' | 'suspended'
    invitedAt: row.invited_at,
    joinedAt: row.member_created_at,
  };
}

async function list(organizationId, pagination) {
  const [countRows] = await db.query(
    'SELECT COUNT(*) AS total FROM organization_members WHERE organization_id = ?',
    [organizationId]
  );
  const total = countRows[0].total;
  const [rows] = await db.query(
    `SELECT m.id, m.role, m.status, m.invited_email, m.invited_at,
            m.created_at AS member_created_at,
            u.public_id AS user_public_id, u.email, u.full_name
     FROM organization_members m
     LEFT JOIN users u ON u.id = m.user_id
     WHERE m.organization_id = ?
     ORDER BY m.id DESC
     LIMIT ? OFFSET ?`,
    [organizationId, pagination.limit, pagination.offset]
  );
  return paginated(rows.map(toPublicMember), pagination, total);
}

/**
 * Creates a pending invite. Returns the raw invite token exactly once (the
 * caller must email it to the invitee — we return it in the response for
 * API testability; the real mail is dispatched via the shared provider).
 */
async function invite(organizationId, actorUserId, actorRole, { email, role }) {
  const normalized = email.trim().toLowerCase();
  if (!ROLE_RANK[role]) throw ApiError.badRequest('Invalid role');

  // Only owners may invite other owners. Every other role is open to admin+.
  if (role === 'owner' && actorRole !== 'owner') {
    throw ApiError.forbidden('Only an owner can invite another owner', {
      code: 'OWNER_REQUIRED',
    });
  }

  return withTransaction(async (conn) => {
    // Reject if the email already corresponds to an ACTIVE member of this org.
    const [existing] = await conn.query(
      `SELECT m.id, m.status FROM organization_members m
       LEFT JOIN users u ON u.id = m.user_id
       WHERE m.organization_id = ? AND (u.email = ? OR m.invited_email = ?)`,
      [organizationId, normalized, normalized]
    );
    const active = existing.find((r) => r.status === 'active');
    if (active) {
      throw ApiError.badRequest('This email is already a member of the organization', {
        code: 'ALREADY_MEMBER',
      });
    }
    const pending = existing.find((r) => r.status === 'invited');
    if (pending) {
      // Re-invite: delete the stale row so we can insert a fresh token.
      await conn.query('DELETE FROM organization_members WHERE id = ?', [pending.id]);
    }

    const token = generateInviteToken();
    const tokenHash = hashInviteToken(token);
    const expiresAt = new Date(Date.now() + INVITE_TTL_HOURS * 3600_000)
      .toISOString()
      .slice(0, 23)
      .replace('T', ' ');

    const [insertResult] = await conn.query(
      `INSERT INTO organization_members
         (organization_id, user_id, invited_email, invited_by,
          invite_token_hash, invite_expires_at, invited_at,
          role, status, created_at)
       VALUES (?, NULL, ?, ?, ?, ?, UTC_TIMESTAMP(3), ?, 'invited', UTC_TIMESTAMP(3))`,
      [organizationId, normalized, actorUserId, tokenHash, expiresAt, role]
    );
    logger.info('Member invited', {
      organizationId,
      memberId: insertResult.insertId,
      email: redactEmail(normalized),
      role,
    });

    return {
      invite: {
        email: normalized,
        role,
        expiresAt,
        // The raw token is returned here for callers (e.g. an email dispatcher
        // reads this response). We never persist it; the hash is in the DB.
        token,
      },
    };
  });
}

/**
 * Updates a member's role within an org. The caller must be admin+.
 *   - viewer → engineer : admin
 *   - engineer → admin  : admin
 *   - admin   → owner   : owner only
 *   - owner   → …       : owner only (and the row being demoted must not be the LAST owner)
 */
async function updateRole(organizationId, actorRole, memberUserPublicId, { role }) {
  return withTransaction(async (conn) => {
    const [rows] = await conn.query(
      `SELECT m.id, m.user_id, m.role, u.public_id AS user_public_id, u.email
       FROM organization_members m
       JOIN users u ON u.id = m.user_id
       WHERE m.organization_id = ? AND u.public_id = ?
       FOR UPDATE`,
      [organizationId, memberUserPublicId]
    );
    const row = rows[0];
    if (!row) throw ApiError.notFound('Member not found');

    // Owner-affecting changes require owner privilege.
    if ((row.role === 'owner' || role === 'owner') && actorRole !== 'owner') {
      throw ApiError.forbidden('Only an owner can promote to or demote from owner', {
        code: 'OWNER_REQUIRED',
      });
    }

    // Prevent emptying the owner seat.
    if (row.role === 'owner' && role !== 'owner') {
      const [owners] = await conn.query(
        `SELECT COUNT(*) AS c FROM organization_members
         WHERE organization_id = ? AND role = 'owner' AND status = 'active'`,
        [organizationId]
      );
      if (owners[0].c <= 1) {
        throw ApiError.badRequest('Cannot demote the last owner of the organization', {
          code: 'LAST_OWNER',
        });
      }
    }

    await conn.query('UPDATE organization_members SET role = ? WHERE id = ?', [role, row.id]);
    return { userId: row.user_public_id, email: row.email, role };
  });
}

/**
 * Removes a member. Last-owner protection applies.
 */
async function remove(organizationId, actorRole, memberUserPublicId) {
  return withTransaction(async (conn) => {
    const [rows] = await conn.query(
      `SELECT m.id, m.role FROM organization_members m
       JOIN users u ON u.id = m.user_id
       WHERE m.organization_id = ? AND u.public_id = ?
       FOR UPDATE`,
      [organizationId, memberUserPublicId]
    );
    const row = rows[0];
    if (!row) throw ApiError.notFound('Member not found');

    if (row.role === 'owner' && actorRole !== 'owner') {
      throw ApiError.forbidden('Only an owner can remove another owner');
    }
    if (row.role === 'owner') {
      const [owners] = await conn.query(
        `SELECT COUNT(*) AS c FROM organization_members
         WHERE organization_id = ? AND role = 'owner' AND status = 'active'`,
        [organizationId]
      );
      if (owners[0].c <= 1) {
        throw ApiError.badRequest('Cannot remove the last owner of the organization');
      }
    }
    await conn.query('DELETE FROM organization_members WHERE id = ?', [row.id]);
  });
}

/**
 * Cancel a pending invite. Admin+.
 */
async function cancelInvite(organizationId, actorRole, inviteMemberRowId) {
  const [rows] = await db.query(
    `SELECT id, role, status FROM organization_members
     WHERE id = ? AND organization_id = ? AND status = 'invited'`,
    [inviteMemberRowId, organizationId]
  );
  const row = rows[0];
  if (!row) throw ApiError.notFound('Invite not found');
  if (row.role === 'owner' && actorRole !== 'owner') {
    throw ApiError.forbidden('Only an owner can cancel an owner invite');
  }
  await db.query('DELETE FROM organization_members WHERE id = ?', [row.id]);
}

/**
 * Consumes an invite token. Returns the org public_id + role on success so
 * the client can redirect into the newly-joined org. If a user with the
 * invited email doesn't exist, creates one on the fly using password +
 * fullName from the request.
 */
async function acceptInvite({ token, password, fullName }) {
  const tokenHash = hashInviteToken(token);
  return withTransaction(async (conn) => {
    const [rows] = await conn.query(
      `SELECT m.id, m.organization_id, m.invited_email, m.invite_expires_at,
              m.role, o.public_id AS org_public_id
       FROM organization_members m
       JOIN organizations o ON o.id = m.organization_id
       WHERE m.invite_token_hash = ? AND m.status = 'invited'
       FOR UPDATE`,
      [tokenHash]
    );
    const row = rows[0];
    if (!row) throw ApiError.badRequest('Invalid or already-used invite token');
    if (new Date(row.invite_expires_at).getTime() < Date.now()) {
      throw ApiError.badRequest('Invite has expired', { code: 'INVITE_EXPIRED' });
    }

    const email = row.invited_email.trim().toLowerCase();

    // Look up or create the user.
    let user;
    const [existing] = await conn.query(
      `SELECT id, public_id, email, full_name, status FROM users WHERE email = ?`,
      [email]
    );
    if (existing.length > 0) {
      user = existing[0];
      if (user.status !== 'active') {
        throw ApiError.forbidden('Account is not active', { code: 'ACCOUNT_INACTIVE' });
      }
    } else {
      if (!password || !fullName) {
        throw ApiError.badRequest('password and fullName are required to accept this invite', {
          code: 'ACCOUNT_SIGNUP_REQUIRED',
        });
      }
      const passwordHash = await hashPassword(password);
      // eslint-disable-next-line global-require
      const { generatePublicId } = require('../../utils/ids');
      const publicId = generatePublicId();
      const [insert] = await conn.query(
        `INSERT INTO users (public_id, email, password_hash, full_name, status)
         VALUES (?, ?, ?, ?, 'active')`,
        [publicId, email, passwordHash, fullName]
      );
      user = { id: insert.insertId, public_id: publicId, email, full_name: fullName };
    }

    // Bind the membership row to the user.
    await conn.query(
      `UPDATE organization_members
       SET user_id = ?, status = 'active',
           invited_email = NULL, invite_token_hash = NULL, invite_expires_at = NULL
       WHERE id = ?`,
      [user.id, row.id]
    );

    logger.info('Invite accepted', { organizationId: row.organization_id, userId: user.id });
    return {
      user: {
        id: user.public_id,
        email: user.email,
        fullName: user.full_name,
      },
      organizationId: row.org_public_id,
      role: row.role,
    };
  });
}

// -----------------------------------------------------------------------------
// Token helpers
// -----------------------------------------------------------------------------

function generateInviteToken() {
  // 32 random bytes → 43-char base64url.
  return crypto.randomBytes(32).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function hashInviteToken(raw) {
  return crypto.createHash('sha256').update(String(raw)).digest('hex');
}

function redactEmail(email) {
  if (!email) return '(unknown)';
  const at = email.indexOf('@');
  if (at <= 1) return '***';
  return `${email[0]}***@${email.slice(at + 1)}`;
}

// Note: for now the invite endpoint returns the raw token in the response so
// the UI can render an "accept invite" link. A production deployment should
// dispatch the link via the existing notifications pipeline — the controller
// is the right place to layer that in once email templates are introduced.
module.exports = {
  list,
  invite,
  updateRole,
  remove,
  cancelInvite,
  acceptInvite,
  INVITE_TTL_HOURS,
};
