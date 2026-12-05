'use strict';

const crypto = require('crypto');
const { env } = require('../config/env');

/**
 * AES-256-GCM encryption for secret values.
 *
 * Wire format of the VARBINARY column:
 *   [ 12 bytes IV ][ 16 bytes GCM auth tag ][ N bytes ciphertext ]
 *
 * Using a fresh random IV per write means the same plaintext encrypts to
 * different ciphertext every time — important so an operator reading the
 * table can't tell which secrets share values.
 *
 * The key is loaded once from env (64 hex chars → 32 bytes). Production
 * refuses to start if it's the all-zeros dev default (see config/env.js).
 */

const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;
const ALGORITHM = 'aes-256-gcm';

function key() {
  return Buffer.from(env.SECRETS_ENCRYPTION_KEY, 'hex');
}

/**
 * Encrypts a plaintext string. Returns a Buffer ready for VARBINARY storage.
 * @param {string} plaintext
 * @returns {Buffer}
 */
function encryptSecret(plaintext) {
  if (typeof plaintext !== 'string') {
    throw new TypeError('encryptSecret: plaintext must be a string');
  }
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key(), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([iv, authTag, ciphertext]);
}

/**
 * Decrypts a VARBINARY blob into its original plaintext. Throws if the
 * auth tag doesn't verify (tampering, wrong key, corruption).
 * @param {Buffer} blob
 * @returns {string}
 */
function decryptSecret(blob) {
  if (!Buffer.isBuffer(blob) || blob.length < IV_LENGTH + AUTH_TAG_LENGTH) {
    throw new Error('decryptSecret: payload too short');
  }
  const iv = blob.subarray(0, IV_LENGTH);
  const authTag = blob.subarray(IV_LENGTH, IV_LENGTH + AUTH_TAG_LENGTH);
  const ciphertext = blob.subarray(IV_LENGTH + AUTH_TAG_LENGTH);
  const decipher = crypto.createDecipheriv(ALGORITHM, key(), iv);
  decipher.setAuthTag(authTag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return plaintext.toString('utf8');
}

module.exports = { encryptSecret, decryptSecret };
