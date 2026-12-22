/**
 * Safe Filesystem Utilities for Portable USB Pendrive Vault
 *
 * Provides atomic writes (write -> fsync -> verify -> backup -> rename),
 * free-space checks, write-permission probes, SQLite header validation,
 * SHA-256 verification, and orphaned temp file cleanup.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'utf8');
const MIN_SQLITE_BYTES = 100;
const TEMP_FILE_PATTERN = /\.tmp_\d+_\d+_[a-f0-9]+$/i;
const LEGACY_TEMP_PATTERN = /\.tmp_\d+$/i;

function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function sha256File(filePath) {
  const buffer = fs.readFileSync(filePath);
  return sha256Buffer(buffer);
}

function isValidSqliteBuffer(buffer) {
  if (!buffer || buffer.length < MIN_SQLITE_BYTES) return false;
  return buffer.subarray(0, 16).equals(SQLITE_HEADER);
}

function isValidSqliteHeader(filePath) {
  try {
    if (!fs.existsSync(filePath)) return false;
    const stats = fs.statSync(filePath);
    if (stats.size < MIN_SQLITE_BYTES) return false;
    const fd = fs.openSync(filePath, 'r');
    const header = Buffer.alloc(16);
    try {
      const bytesRead = fs.readSync(fd, header, 0, 16, 0);
      if (bytesRead < 16) return false;
    } finally {
      fs.closeSync(fd);
    }
    return header.equals(SQLITE_HEADER);
  } catch (_) {
    return false;
  }
}

/**
 * Returns available bytes on the filesystem containing targetDir, or null if unsupported.
 */
function getAvailableBytes(targetDir) {
  try {
    let checkPath = path.resolve(targetDir);
    while (!fs.existsSync(checkPath)) {
      const parent = path.dirname(checkPath);
      if (parent === checkPath) break;
      checkPath = parent;
    }
    if (typeof fs.statfsSync === 'function') {
      const stat = fs.statfsSync(checkPath);
      return Number(stat.bavail) * Number(stat.bsize);
    }
  } catch (_) {}
  return null;
}

/**
 * Ensures targetDir exists and is actually writable (probes create + fsync + unlink).
 */
function ensureWritableDir(targetDir) {
  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true });
  }
  const probePath = path.join(targetDir, `.write_probe_${process.pid}_${crypto.randomBytes(4).toString('hex')}`);
  let fd;
  try {
    fd = fs.openSync(probePath, 'w');
    fs.writeSync(fd, Buffer.from('ok'));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.unlinkSync(probePath);
  } catch (err) {
    if (fd !== null && fd !== undefined) {
      try { fs.closeSync(fd); } catch (_) {}
    }
    try { if (fs.existsSync(probePath)) fs.unlinkSync(probePath); } catch (_) {}
    const e = new Error(`Storage location is not writable (${targetDir}): ${err.message}`);
    e.code = err.code || 'WRITE_PERMISSION_ERROR';
    throw e;
  }
}

function makeTempPath(filePath) {
  return `${filePath}.tmp_${process.pid}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
}

function renameWithRetrySync(src, dst, maxAttempts = 5) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      fs.renameSync(src, dst);
      return;
    } catch (err) {
      lastErr = err;
      if (err.code !== 'EPERM' && err.code !== 'EBUSY' && err.code !== 'EACCES') {
        throw err;
      }
      // Short synchronous wait for Windows antivirus / indexer lock release
      const waitUntil = Date.now() + 40 * attempt;
      while (Date.now() < waitUntil) { /* spin briefly */ }
    }
  }
  throw lastErr;
}

/**
 * Atomically writes buffer to filePath with:
 * 1. Free-space verification
 * 2. Temp file write + fsync
 * 3. Read-back size, SHA-256, and optional custom validator check
 * 4. Safe rolling backup (never replaces valid backup with corrupted file)
 * 5. Atomic rename with Windows lock retry
 */
function atomicWriteBufferSync(filePath, buffer, options = {}) {
  if (!Buffer.isBuffer(buffer)) {
    buffer = Buffer.from(buffer);
  }
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const minFreeBytes = options.minFreeBytes !== undefined
    ? options.minFreeBytes
    : Math.max(buffer.length * 2 + 262144, 1024 * 1024);

  const avail = getAvailableBytes(dir);
  if (avail !== null && avail < minFreeBytes) {
    const err = new Error(
      `Insufficient storage space on ${dir}. Available: ${(avail / (1024 * 1024)).toFixed(2)} MB, required: ${(minFreeBytes / (1024 * 1024)).toFixed(2)} MB.`
    );
    err.code = 'ENOSPC';
    throw err;
  }

  if (typeof options.verifyBuffer === 'function' && !options.verifyBuffer(buffer)) {
    const err = new Error(`Refusing to write invalid or corrupted data to ${filePath}.`);
    err.code = 'INVALID_DATA';
    throw err;
  }

  const expectedHash = sha256Buffer(buffer);
  const tempPath = makeTempPath(filePath);
  let fd = null;

  try {
    fd = fs.openSync(tempPath, 'w');
    fs.writeSync(fd, buffer, 0, buffer.length, 0);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;

    // Verify written temp file before touching destination
    const writtenBuf = fs.readFileSync(tempPath);
    if (writtenBuf.length !== buffer.length || sha256Buffer(writtenBuf) !== expectedHash) {
      const err = new Error(`Write verification failed for ${filePath}: checksum or size mismatch.`);
      err.code = 'VERIFY_FAILED';
      throw err;
    }

    if (typeof options.verifyFile === 'function' && !options.verifyFile(tempPath)) {
      const err = new Error(`Write verification failed for ${filePath}: format validation failed.`);
      err.code = 'VERIFY_FAILED';
      throw err;
    }

    // Create rolling backup ONLY if existing target passes validation
    if (options.backupPath && fs.existsSync(filePath)) {
      const shouldBackup = typeof options.shouldBackup === 'function'
        ? options.shouldBackup(filePath)
        : true;
      if (shouldBackup) {
        const bakTemp = makeTempPath(options.backupPath);
        try {
          fs.copyFileSync(filePath, bakTemp);
          const bakFd = fs.openSync(bakTemp, 'r+');
          try { fs.fsyncSync(bakFd); } finally { fs.closeSync(bakFd); }
          renameWithRetrySync(bakTemp, options.backupPath);
        } catch (bakErr) {
          try { if (fs.existsSync(bakTemp)) fs.unlinkSync(bakTemp); } catch (_) {}
          if (options.requireBackup) throw bakErr;
        }
      }
    }

    // Atomic replacement
    renameWithRetrySync(tempPath, filePath);

    return {
      path: filePath,
      size: buffer.length,
      sha256: expectedHash
    };
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
    try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); } catch (_) {}
    throw err;
  }
}

async function atomicWriteBufferAsync(filePath, buffer, options = {}) {
  if (!Buffer.isBuffer(buffer)) {
    buffer = Buffer.from(buffer);
  }
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    await fs.promises.mkdir(dir, { recursive: true });
  }

  const minFreeBytes = options.minFreeBytes !== undefined
    ? options.minFreeBytes
    : Math.max(buffer.length * 2 + 262144, 1024 * 1024);

  const avail = getAvailableBytes(dir);
  if (avail !== null && avail < minFreeBytes) {
    const err = new Error(
      `Insufficient storage space on ${dir}. Available: ${(avail / (1024 * 1024)).toFixed(2)} MB, required: ${(minFreeBytes / (1024 * 1024)).toFixed(2)} MB.`
    );
    err.code = 'ENOSPC';
    throw err;
  }

  if (typeof options.verifyBuffer === 'function' && !options.verifyBuffer(buffer)) {
    const err = new Error(`Refusing to write invalid or corrupted data to ${filePath}.`);
    err.code = 'INVALID_DATA';
    throw err;
  }

  const expectedHash = sha256Buffer(buffer);
  const tempPath = makeTempPath(filePath);
  let handle = null;

  try {
    handle = await fs.promises.open(tempPath, 'w');
    await handle.writeFile(buffer);
    await handle.sync();
    await handle.close();
    handle = null;

    const writtenBuf = await fs.promises.readFile(tempPath);
    if (writtenBuf.length !== buffer.length || sha256Buffer(writtenBuf) !== expectedHash) {
      const err = new Error(`Write verification failed for ${filePath}: checksum or size mismatch.`);
      err.code = 'VERIFY_FAILED';
      throw err;
    }

    if (typeof options.verifyFile === 'function' && !options.verifyFile(tempPath)) {
      const err = new Error(`Write verification failed for ${filePath}: format validation failed.`);
      err.code = 'VERIFY_FAILED';
      throw err;
    }

    if (options.backupPath && fs.existsSync(filePath)) {
      const shouldBackup = typeof options.shouldBackup === 'function'
        ? options.shouldBackup(filePath)
        : true;
      if (shouldBackup) {
        const bakTemp = makeTempPath(options.backupPath);
        try {
          await fs.promises.copyFile(filePath, bakTemp);
          const bakHandle = await fs.promises.open(bakTemp, 'r+');
          try { await bakHandle.sync(); } finally { await bakHandle.close(); }
          renameWithRetrySync(bakTemp, options.backupPath);
        } catch (bakErr) {
          try { if (fs.existsSync(bakTemp)) await fs.promises.unlink(bakTemp); } catch (_) {}
          if (options.requireBackup) throw bakErr;
        }
      }
    }

    renameWithRetrySync(tempPath, filePath);

    return {
      path: filePath,
      size: buffer.length,
      sha256: expectedHash
    };
  } catch (err) {
    if (handle !== null) {
      try { await handle.close(); } catch (_) {}
    }
    try { if (fs.existsSync(tempPath)) await fs.promises.unlink(tempPath); } catch (_) {}
    throw err;
  }
}

function atomicWriteJsonSync(filePath, obj, options = {}) {
  const json = JSON.stringify(obj, null, 2);
  const buffer = Buffer.from(json, 'utf8');
  return atomicWriteBufferSync(filePath, buffer, {
    ...options,
    verifyFile: (tmpPath) => {
      try {
        JSON.parse(fs.readFileSync(tmpPath, 'utf8'));
        return true;
      } catch (_) {
        return false;
      }
    }
  });
}

function isTempArtifact(fileName) {
  return TEMP_FILE_PATTERN.test(fileName) || LEGACY_TEMP_PATTERN.test(fileName) || fileName.startsWith('.write_probe_');
}

/**
 * Finds and optionally removes orphaned temporary files from interrupted writes.
 */
function cleanupOrphanedTempFiles(dir, options = {}) {
  const remove = options.remove !== false;
  const maxAgeMs = options.maxAgeMs !== undefined ? options.maxAgeMs : 0;
  const found = [];
  const removed = [];

  if (!dir || !fs.existsSync(dir)) {
    return { found, removed };
  }

  try {
    const entries = fs.readdirSync(dir);
    const now = Date.now();
    for (const entry of entries) {
      if (!isTempArtifact(entry)) continue;
      const fullPath = path.join(dir, entry);
      try {
        const stat = fs.statSync(fullPath);
        if (stat.isFile() && (maxAgeMs <= 0 || (now - stat.mtimeMs >= maxAgeMs))) {
          found.push(fullPath);
          if (remove) {
            fs.unlinkSync(fullPath);
            removed.push(fullPath);
          }
        }
      } catch (_) {}
    }
  } catch (_) {}

  return { found, removed };
}

module.exports = {
  SQLITE_HEADER,
  MIN_SQLITE_BYTES,
  sha256Buffer,
  sha256File,
  isValidSqliteBuffer,
  isValidSqliteHeader,
  getAvailableBytes,
  ensureWritableDir,
  atomicWriteBufferSync,
  atomicWriteBufferAsync,
  atomicWriteJsonSync,
  cleanupOrphanedTempFiles,
  renameWithRetrySync
};
