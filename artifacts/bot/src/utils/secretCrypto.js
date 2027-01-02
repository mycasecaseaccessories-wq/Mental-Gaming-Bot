/**
 * secretCrypto — AES-256-GCM encryption for secrets stored in MongoDB
 * (currently Outline server management API URLs).
 *
 * Key material: OUTLINE_ENCRYPTION_KEY if set, otherwise SESSION_SECRET
 * (sha256-derived; backups use their own scrypt+GCM format). The bot and the api-server
 * MUST share the same secret or the API cannot decrypt server URLs.
 * Format: enc:v1:<iv b64>:<tag b64>:<ciphertext b64>
 * Plaintext values (legacy / not yet migrated) pass through decryptSecret.
 */
const crypto = require('crypto');

function _key() {
  const secret = process.env.OUTLINE_ENCRYPTION_KEY || process.env.SESSION_SECRET;
  if (!secret) {
    // Fail closed: hardcoded fallback would be public in this repo.
    throw new Error('OUTLINE_ENCRYPTION_KEY or SESSION_SECRET must be configured');
  }
  return crypto.createHash('sha256').update(secret).digest();
}

function encryptSecret(plain) {
  if (!plain) return plain;
  if (String(plain).startsWith('enc:v1:')) return plain;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', _key(), iv);
  const ct = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('base64')}:${tag.toString('base64')}:${ct.toString('base64')}`;
}

function decryptSecret(stored) {
  if (!stored || !String(stored).startsWith('enc:v1:')) return stored;
  const [, , ivB64, tagB64, ctB64] = String(stored).split(':');
  const decipher = crypto.createDecipheriv('aes-256-gcm', _key(), Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(ctB64, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

module.exports = { encryptSecret, decryptSecret };
