const crypto = require('crypto');

const LEGACY_HASH_ALGORITHM = 'sha256';
const SCRYPT_PREFIX = 'scrypt';
const SCRYPT_KEYLEN = 64;
const SALT_BYTES = 16;

function hashPassword(password) {
  if (!password || typeof password !== 'string') {
    throw new Error('Password must be a non-empty string');
  }
  const salt = crypto.randomBytes(SALT_BYTES).toString('hex');
  const derived = crypto.scryptSync(password, salt, SCRYPT_KEYLEN).toString('hex');
  return `${SCRYPT_PREFIX}$${salt}$${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!password || typeof password !== 'string' || !storedHash || typeof storedHash !== 'string') {
    return false;
  }

  // Salted scrypt format: scrypt$<saltHex>$<hashHex>
  if (storedHash.startsWith(`${SCRYPT_PREFIX}$`)) {
    const parts = storedHash.split('$');
    if (parts.length !== 3) return false;
    const [, salt, expectedHex] = parts;
    if (!salt || !expectedHex) return false;
    const derived = crypto.scryptSync(password, salt, SCRYPT_KEYLEN);
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  }

  // Backward compatibility: legacy 64-char unsalted SHA-256 hex hashes
  const computed = Buffer.from(
    crypto.createHash(LEGACY_HASH_ALGORITHM).update(password).digest('hex'),
    'utf8'
  );
  const expected = Buffer.from(storedHash, 'utf8');
  if (computed.length !== expected.length) return false;
  return crypto.timingSafeEqual(computed, expected);
}

function needsRehash(storedHash) {
  return typeof storedHash === 'string' && !storedHash.startsWith(`${SCRYPT_PREFIX}$`);
}

function generateResetToken() {
  return crypto.randomBytes(32).toString('hex');
}

module.exports = { hashPassword, verifyPassword, needsRehash, generateResetToken };
