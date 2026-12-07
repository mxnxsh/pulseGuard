-- Phase 18 — Team & Governance.
--
-- Extends organization_members for the invite flow and ensures api_keys has
-- an opaque public identifier so values can be referenced without exposing
-- an auto-increment id to clients.

-- @UP

ALTER TABLE organization_members
  -- Email that was invited (nullable; set only for pending invites so a user
  -- row doesn't need to exist yet). Cleared when the invite is accepted and
  -- the user_id is bound.
  ADD COLUMN invited_email VARCHAR(254) NULL AFTER user_id,
  -- Who sent the invite. Preserved after acceptance for the audit trail.
  ADD COLUMN invited_by BIGINT UNSIGNED NULL AFTER invited_email,
  -- Signed opaque token presented by the invitee to accept. CHAR(64) stores a
  -- hex-encoded SHA-256 of the raw token; the raw token is never persisted.
  ADD COLUMN invite_token_hash CHAR(64) NULL AFTER invited_by,
  ADD COLUMN invite_expires_at DATETIME(3) NULL AFTER invite_token_hash,
  ADD COLUMN invited_at DATETIME(3) NULL AFTER invite_expires_at,
  ADD UNIQUE KEY uq_member_invite_hash (invite_token_hash),
  ADD KEY idx_member_invite_email (organization_id, invited_email),
  ADD CONSTRAINT fk_member_invited_by FOREIGN KEY (invited_by) REFERENCES users(id)
    ON DELETE SET NULL;

-- Relax the user_id NOT NULL constraint — pending invites have no user yet.
ALTER TABLE organization_members
  MODIFY COLUMN user_id BIGINT UNSIGNED NULL;

-- Give api_keys an external public_id so clients never see raw auto-increment ids.
ALTER TABLE api_keys
  ADD COLUMN public_id CHAR(26) NULL AFTER id,
  ADD UNIQUE KEY uq_api_key_public (public_id);

-- Backfill existing rows; schema baseline has none in production but seed/dev may.
UPDATE api_keys
   SET public_id = LPAD(HEX(RANDOM_BYTES(13)), 26, '0')
 WHERE public_id IS NULL;

ALTER TABLE api_keys
  MODIFY COLUMN public_id CHAR(26) NOT NULL;

-- @DOWN

ALTER TABLE api_keys
  DROP KEY uq_api_key_public,
  DROP COLUMN public_id;

ALTER TABLE organization_members
  DROP FOREIGN KEY fk_member_invited_by,
  DROP KEY uq_member_invite_hash,
  DROP KEY idx_member_invite_email,
  DROP COLUMN invited_at,
  DROP COLUMN invite_expires_at,
  DROP COLUMN invite_token_hash,
  DROP COLUMN invited_by,
  DROP COLUMN invited_email,
  MODIFY COLUMN user_id BIGINT UNSIGNED NOT NULL;
