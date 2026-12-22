/**
 * AES-256-GCM + scrypt Vault Encryption Module
 *
 * Container binary layout (overhead = 70 bytes):
 *   [0..7]   Magic:   "JEVENC01" (8 bytes ASCII)
 *   [8]      Version: 0x01 (1 byte)
 *   [9]      Flags:   0x00 (1 byte)
 *   [10..41] Salt:    32 bytes random (used with scrypt N=16384, r=8, p=1)
 *   [42..53] IV:      12 bytes random (MUST be unique per write)
 *   [54..69] Tag:     16 bytes GCM authentication tag
 *   [70..]   Ciphertext (encrypted SQLite database bytes)
 *
 * Keys are derived in volatile RAM and zeroed out with wipeKey() on lock/unmount.
 * No plaintext SQLite bytes are ever written to disk when encryption is enabled.
 */
const crypto = require('crypto');
const fs = require('fs');
const { isValidSqliteBuffer, isValidSqliteHeader } = require('../utils/safe_fs');

const ENC_MAGIC = Buffer.from('JEVENC01', 'ascii'); // 8 bytes
const ENC_VERSION = 0x01;
const ENC_FLAGS = 0x00;
const SALT_LEN = 32;
const IV_LEN = 12;
const TAG_LEN = 16;
const HEADER_LEN = ENC_MAGIC.length + 1 + 1 + SALT_LEN + IV_LEN + TAG_LEN; // 70 bytes
const KEY_LEN = 32; // AES-256
const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1 };

function isEncryptedBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < HEADER_LEN) return false;
  return buffer.subarray(0, 8).equals(ENC_MAGIC) && buffer[8] === ENC_VERSION;
}

function isEncryptedFile(filePath) {
  let fd = null;
  try {
    if (!fs.existsSync(filePath)) return false;
    const stats = fs.statSync(filePath);
    if (stats.size < HEADER_LEN) return false;
    fd = fs.openSync(filePath, 'r');
    const hdr = Buffer.alloc(10);
    const bytesRead = fs.readSync(fd, hdr, 0, 10, 0);
    if (bytesRead < 10) return false;
    return hdr.subarray(0, 8).equals(ENC_MAGIC) && hdr[8] === ENC_VERSION;
  } catch (_) {
    return false;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
  }
}

function readEncryptionSalt(bufferOrPath) {
  let hdr;
  if (Buffer.isBuffer(bufferOrPath)) {
    if (!isEncryptedBuffer(bufferOrPath)) return null;
    return Buffer.from(bufferOrPath.subarray(10, 10 + SALT_LEN));
  }
  let fd = null;
  try {
    fd = fs.openSync(bufferOrPath, 'r');
    hdr = Buffer.alloc(HEADER_LEN);
    const bytesRead = fs.readSync(fd, hdr, 0, HEADER_LEN, 0);
    if (bytesRead < HEADER_LEN || !isEncryptedBuffer(hdr)) return null;
    return Buffer.from(hdr.subarray(10, 10 + SALT_LEN));
  } catch (_) {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
  }
}

function deriveKey(password, salt) {
  if (!password || typeof password !== 'string') {
    throw new Error('Vault password must be a non-empty string.');
  }
  if (!Buffer.isBuffer(salt) || salt.length !== SALT_LEN) {
    throw new Error('Invalid KDF salt.');
  }
  return crypto.scryptSync(password, salt, KEY_LEN, SCRYPT_OPTIONS);
}

/**
 * Encrypts a Buffer using AES-256-GCM.
 * Accepts either a string password (derives key with fresh random salt)
 * or an object { key, salt } for fast repeated saves in an unlocked session.
 * Always generates a fresh random 12-byte IV on every call.
 */
function encryptBuffer(plainBuffer, passwordOrKeyCtx) {
  if (!Buffer.isBuffer(plainBuffer)) {
    plainBuffer = Buffer.from(plainBuffer);
  }

  let key;
  let salt;
  let shouldWipe = false;

  if (typeof passwordOrKeyCtx === 'string') {
    salt = crypto.randomBytes(SALT_LEN);
    key = deriveKey(passwordOrKeyCtx, salt);
    shouldWipe = true;
  } else if (passwordOrKeyCtx && Buffer.isBuffer(passwordOrKeyCtx.key) && Buffer.isBuffer(passwordOrKeyCtx.salt)) {
    key = passwordOrKeyCtx.key;
    salt = passwordOrKeyCtx.salt;
  } else {
    throw new Error('Encryption password or key context is required.');
  }

  try {
    const iv = crypto.randomBytes(IV_LEN);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ciphertext = Buffer.concat([cipher.update(plainBuffer), cipher.final()]);
    const tag = cipher.getAuthTag();

    const meta = Buffer.alloc(2);
    meta[0] = ENC_VERSION;
    meta[1] = ENC_FLAGS;

    return Buffer.concat([ENC_MAGIC, meta, salt, iv, tag, ciphertext]);
  } finally {
    if (shouldWipe) wipeKey(key);
  }
}

/**
 * Decrypts an AES-256-GCM container buffer.
 * Throws typed error (code: 'WRONG_PASSWORD_OR_CORRUPTED') if authentication fails.
 */
function decryptBuffer(encBuffer, passwordOrKeyCtx) {
  if (!isEncryptedBuffer(encBuffer)) {
    const err = new Error('File is not a valid encrypted Jwellers Edith vault container.');
    err.code = 'NOT_ENCRYPTED';
    throw err;
  }

  const salt = encBuffer.subarray(10, 10 + SALT_LEN);
  const iv = encBuffer.subarray(10 + SALT_LEN, 10 + SALT_LEN + IV_LEN);
  const tag = encBuffer.subarray(10 + SALT_LEN + IV_LEN, HEADER_LEN);
  const ciphertext = encBuffer.subarray(HEADER_LEN);

  let key;
  let shouldWipe = false;

  if (typeof passwordOrKeyCtx === 'string') {
    key = deriveKey(passwordOrKeyCtx, salt);
    shouldWipe = true;
  } else if (passwordOrKeyCtx && Buffer.isBuffer(passwordOrKeyCtx.key)) {
    key = passwordOrKeyCtx.key;
  } else {
    const err = new Error('Vault password is required to decrypt this database.');
    err.code = 'VAULT_ENCRYPTED';
    throw err;
  }

  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch (authErr) {
    const err = new Error('Incorrect storage password or encrypted database has been tampered with.');
    err.code = 'WRONG_PASSWORD_OR_CORRUPTED';
    throw err;
  } finally {
    if (shouldWipe) wipeKey(key);
  }
}

function wipeKey(keyBufOrCtx) {
  if (!keyBufOrCtx) return;
  if (Buffer.isBuffer(keyBufOrCtx)) {
    keyBufOrCtx.fill(0);
    return;
  }
  if (Buffer.isBuffer(keyBufOrCtx.key)) {
    keyBufOrCtx.key.fill(0);
  }
  if (Buffer.isBuffer(keyBufOrCtx.salt)) {
    keyBufOrCtx.salt.fill(0);
  }
}

function createKeyContext(password, existingSalt = null) {
  const salt = existingSalt && Buffer.isBuffer(existingSalt) && existingSalt.length === SALT_LEN
    ? Buffer.from(existingSalt)
    : crypto.randomBytes(SALT_LEN);
  const key = deriveKey(password, salt);
  return { key, salt };
}

function isValidVaultPayloadBuffer(buffer) {
  if (!Buffer.isBuffer(buffer)) return false;
  return isEncryptedBuffer(buffer) || isValidSqliteBuffer(buffer);
}

function isValidVaultPayloadFile(filePath) {
  return isEncryptedFile(filePath) || isValidSqliteHeader(filePath);
}

module.exports = {
  ENC_MAGIC,
  ENC_VERSION,
  SALT_LEN,
  IV_LEN,
  TAG_LEN,
  HEADER_LEN,
  KEY_LEN,
  isEncryptedBuffer,
  isEncryptedFile,
  readEncryptionSalt,
  deriveKey,
  createKeyContext,
  encryptBuffer,
  decryptBuffer,
  wipeKey,
  isValidVaultPayloadBuffer,
  isValidVaultPayloadFile
};
