const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const EventEmitter = require('events');
const connection = require('../database/connection');
const { initialize } = require('../database/init');
const BackupManager = require('../database/backup_manager');
const logger = require('../logging/logger');
const {
  isValidSqliteHeader,
  getAvailableBytes,
  ensureWritableDir,
  atomicWriteBufferSync,
  atomicWriteJsonSync,
  cleanupOrphanedTempFiles,
  sha256File
} = require('../utils/safe_fs');
const {
  isEncryptedFile,
  isValidVaultPayloadFile
} = require('../security/vault_crypto');

const VAULT_FOLDER = '.jwellers_vault';
const VAULT_SIG_FILE = '.vault_sig';
const VAULT_DB_FILE = 'jwellers_edith.db';
const VAULT_SYNC_HISTORY_FILE = 'sync_history.json';
const VAULT_MAGIC = 'EDITH_VAULT_V1';
const LEGACY_SECRET_SALT = 'edith_hw_vault_2026_offline_security_token';
const SECRET_SALT = process.env.JE_VAULT_SECRET || LEGACY_SECRET_SALT;
const MIN_VAULT_FREE_BYTES = 5 * 1024 * 1024; // 5 MB safety buffer

function normalizeDriveRoot(driveLetter) {
  if (!driveLetter) return null;
  const trimmed = String(driveLetter).trim();
  // Allow full directory path only for explicit virtual/test paths if needed; otherwise normalize Windows drive letter
  const match = trimmed.match(/^([A-Za-z]):?([\\\/]?)$/);
  if (!match) return null;
  return `${match[1].toUpperCase()}:\\`;
}

function getDeviceId() {
  const raw = `${os.hostname()}|${os.platform()}|${os.arch()}|${os.userInfo().username || 'user'}`;
  return 'dev_' + crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12);
}

class UsbVaultService extends EventEmitter {
  constructor() {
    super();
    this.status = 'LOCKED'; // 'LOCKED' | 'NEEDS_PASSWORD' | 'MOUNTED'
    this.activeVault = null;
    this.pendingVault = null;
    this.watcherTimer = null;
    this.pollIntervalMs = 400;
    this.isProcessing = false;
    this._busyOps = 0;
    this._consecutiveMisses = 0;
    this.lastError = null;
    this.lastIntegrity = null;
    this.lastBackupAt = null;
    this.lastSyncAt = null;
    this.recoveredTempFiles = 0;
    this.deviceId = getDeviceId();
  }

  /**
   * Generates cryptographic HMAC signature for vault authenticity
   */
  generateSignature(vaultId, createdAt, secret = SECRET_SALT) {
    const data = `${VAULT_MAGIC}:${vaultId}:${createdAt}:${secret}`;
    return crypto.createHmac('sha256', secret).update(data).digest('hex');
  }

  /**
   * Verifies the authenticity of a .vault_sig payload safely (no timingSafeEqual length throw).
   * Supports custom JE_VAULT_SECRET env override while remaining backward-compatible with legacy signatures.
   */
  verifySignature(sigData) {
    if (
      !sigData ||
      sigData.magic !== VAULT_MAGIC ||
      typeof sigData.vaultId !== 'string' || !sigData.vaultId ||
      typeof sigData.createdAt !== 'string' || !sigData.createdAt ||
      typeof sigData.signature !== 'string' || !/^[a-f0-9]{64}$/i.test(sigData.signature)
    ) {
      return false;
    }
    const secrets = SECRET_SALT !== LEGACY_SECRET_SALT ? [SECRET_SALT, LEGACY_SECRET_SALT] : [SECRET_SALT];
    try {
      const a = Buffer.from(sigData.signature, 'hex');
      for (const secret of secrets) {
        const expected = this.generateSignature(sigData.vaultId, sigData.createdAt, secret);
        const b = Buffer.from(expected, 'hex');
        if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
          return true;
        }
      }
      return false;
    } catch (_) {
      return false;
    }
  }

  /**
   * Returns list of candidate Windows drives (D: through Z:, excluding C:) asynchronously
   */
  async getCandidateDriveRootsAsync() {
    const drives = 'DEFGHIJKLMNOPQRSTUVWXYZ'.split('');
    const checkPromises = drives.map(async (letter) => {
      const root = `${letter}:\\`;
      try {
        await fs.promises.access(root, fs.constants.F_OK);
        return root;
      } catch (_) {
        return null;
      }
    });
    const results = await Promise.all(checkPromises);
    return results.filter(Boolean);
  }

  /**
   * Returns list of candidate Windows drives (D: through Z:, excluding C:) synchronously (fallback)
   */
  getCandidateDriveRoots() {
    const drives = 'DEFGHIJKLMNOPQRSTUVWXYZ'.split('');
    const validRoots = [];
    for (const letter of drives) {
      const root = `${letter}:\\`;
      try {
        if (fs.existsSync(root)) {
          validRoots.push(root);
        }
      } catch (_) {}
    }
    return validRoots;
  }

  _buildCandidate(driveRoot, sigData) {
    const vaultDir = path.join(driveRoot, VAULT_FOLDER);
    return {
      driveRoot,
      driveLetter: /^[A-Za-z]:/.test(driveRoot) ? driveRoot.substring(0, 2).toUpperCase() : 'VIRTUAL',
      vaultDir,
      sigPath: path.join(vaultDir, VAULT_SIG_FILE),
      dbPath: path.join(vaultDir, VAULT_DB_FILE),
      sigData
    };
  }

  /**
   * Scans all connected drives for an authorized Jwellers Edith vault asynchronously.
   * Optionally matches a specific vaultId (for drive-letter changes).
   */
  async scanForAuthorizedVaultAsync(preferredVaultId = null) {
    const candidateRoots = await this.getCandidateDriveRootsAsync();
    let fallback = null;

    for (const driveRoot of candidateRoots) {
      const vaultDir = path.join(driveRoot, VAULT_FOLDER);
      const sigPath = path.join(vaultDir, VAULT_SIG_FILE);
      const dbPath = path.join(vaultDir, VAULT_DB_FILE);

      try {
        await fs.promises.access(sigPath, fs.constants.R_OK);
        await fs.promises.access(dbPath, fs.constants.R_OK);

        const rawSig = await fs.promises.readFile(sigPath, 'utf8');
        const sigData = JSON.parse(rawSig);
        if (this.verifySignature(sigData)) {
          const candidate = this._buildCandidate(driveRoot, sigData);
          if (preferredVaultId && sigData.vaultId === preferredVaultId) {
            return candidate;
          }
          if (!fallback) fallback = candidate;
        }
      } catch (_) {}
    }
    return preferredVaultId ? null : fallback;
  }

  /**
   * Scans all connected drives for an authorized Jwellers Edith vault synchronously
   */
  scanForAuthorizedVault(preferredVaultId = null) {
    const candidateRoots = this.getCandidateDriveRoots();
    let fallback = null;

    for (const driveRoot of candidateRoots) {
      const vaultDir = path.join(driveRoot, VAULT_FOLDER);
      const sigPath = path.join(vaultDir, VAULT_SIG_FILE);
      const dbPath = path.join(vaultDir, VAULT_DB_FILE);

      if (fs.existsSync(sigPath) && fs.existsSync(dbPath)) {
        try {
          const rawSig = fs.readFileSync(sigPath, 'utf8');
          const sigData = JSON.parse(rawSig);
          if (this.verifySignature(sigData)) {
            const candidate = this._buildCandidate(driveRoot, sigData);
            if (preferredVaultId && sigData.vaultId === preferredVaultId) {
              return candidate;
            }
            if (!fallback) fallback = candidate;
          }
        } catch (err) {
          logger.warn(`Invalid or unreadable signature on ${driveRoot}: ${err.message}`);
        }
      }
    }
    return preferredVaultId ? null : fallback;
  }

  _readVaultMetadata(vaultDir) {
    let lastSyncAt = null;
    try {
      const syncPath = path.join(vaultDir, VAULT_SYNC_HISTORY_FILE);
      if (fs.existsSync(syncPath)) {
        const hist = JSON.parse(fs.readFileSync(syncPath, 'utf8'));
        if (Array.isArray(hist) && hist.length > 0) {
          lastSyncAt = hist[hist.length - 1].timestamp || null;
        }
      }
    } catch (_) {}

    let lastBackupAt = null;
    try {
      const bm = new BackupManager();
      const latest = bm.findLatestValidBackup(vaultDir);
      if (latest) {
        lastBackupAt = latest.createdAt || null;
      }
    } catch (_) {}

    return { lastSyncAt, lastBackupAt };
  }

  /**
   * Mounts the detected vault, cleans orphaned temp files, verifies DB integrity, and initializes schema.
   * For AES-256-GCM encrypted vaults without a password, transitions cleanly to NEEDS_PASSWORD.
   */
  async mountVault(vaultCandidate, options = {}) {
    if (this.status === 'MOUNTED') return this.getVaultState();

    logger.info(`[UsbVault] Authorizing and mounting vault from ${vaultCandidate.driveRoot}...`);

    try {
      if (!vaultCandidate || !this.verifySignature(vaultCandidate.sigData)) {
        throw new Error('Vault signature verification failed.');
      }

      // If vault database is encrypted and caller has not supplied password/key, pause for unlock
      const encryptedOnDisk = fs.existsSync(vaultCandidate.dbPath) && isEncryptedFile(vaultCandidate.dbPath);
      if (encryptedOnDisk && !options.encryptionPassword && !options.encryptionKeyCtx) {
        this.pendingVault = vaultCandidate;
        this.status = 'NEEDS_PASSWORD';
        this.lastError = null;
        logger.info(`[UsbVault] Encrypted storage detected on ${vaultCandidate.driveLetter}; waiting for unlock password.`);
        const state = this.getVaultState();
        this.emit('vault:needsPassword', state);
        return state;
      }

      // Clean up orphaned .tmp_* files left behind by interrupted writes
      const cleanup = cleanupOrphanedTempFiles(vaultCandidate.vaultDir, { remove: true });
      this.recoveredTempFiles = cleanup.removed.length;
      if (cleanup.removed.length > 0) {
        logger.warn(`[UsbVault] Cleaned ${cleanup.removed.length} interrupted temporary file(s) on ${vaultCandidate.driveLetter}`);
      }

      this.activeVault = {
        driveRoot: vaultCandidate.driveRoot,
        driveLetter: vaultCandidate.driveLetter,
        vaultDir: vaultCandidate.vaultDir,
        sigPath: vaultCandidate.sigPath,
        dbPath: vaultCandidate.dbPath,
        vaultId: vaultCandidate.sigData.vaultId,
        shopName: vaultCandidate.sigData.shopName || 'Jwellers Edith',
        mountedAt: new Date().toISOString()
      };
      this.pendingVault = null;

      // Open database directly on the USB drive (decrypts in RAM if encrypted + validates integrity)
      await connection.open(vaultCandidate.dbPath, {
        encryptionPassword: options.encryptionPassword || null,
        encryptionKeyCtx: options.encryptionKeyCtx || null
      });

      // Verify / initialize schemas on the vault
      await initialize(vaultCandidate.dbPath);

      // Run full integrity check on mount
      const db = connection.getDb();
      this.lastIntegrity = typeof db.checkIntegrity === 'function' ? db.checkIntegrity() : { ok: true, integrityCheck: 'ok' };
      if (!this.lastIntegrity.ok) {
        logger.warn(`[UsbVault] Integrity warning on ${vaultCandidate.driveLetter}: ${this.lastIntegrity.integrityCheck}`);
      }

      // If newly encrypted DB doesn't exist on disk yet, flush initial encrypted snapshot immediately
      if (db.isEncrypted && !fs.existsSync(vaultCandidate.dbPath)) {
        db.flushSync({ strict: true });
      }

      // Configure disk logging strictly on USB drive
      const logDir = path.join(vaultCandidate.vaultDir, 'logs');
      if (!fs.existsSync(logDir)) {
        fs.mkdirSync(logDir, { recursive: true });
      }
      logger.init({ logDir });

      const meta = this._readVaultMetadata(vaultCandidate.vaultDir);
      this.lastSyncAt = meta.lastSyncAt;
      this.lastBackupAt = meta.lastBackupAt;
      this.lastError = null;
      this.status = 'MOUNTED';

      logger.info(`[UsbVault] Vault mounted successfully on ${vaultCandidate.driveLetter} (ID: ${this.activeVault.vaultId}, encrypted: ${!!db.isEncrypted})`);

      const state = this.getVaultState();
      this.emit('vault:connected', state);
      return state;
    } catch (err) {
      if (err.code === 'WRONG_PASSWORD_OR_CORRUPTED') {
        this.pendingVault = vaultCandidate;
        this.activeVault = null;
        this.status = 'NEEDS_PASSWORD';
        this.lastError = {
          message: err.message,
          code: err.code,
          hasBackup: !!err.hasBackup,
          backupPath: err.backupPath || null,
          driveLetter: vaultCandidate ? vaultCandidate.driveLetter : null,
          vaultDir: vaultCandidate ? vaultCandidate.vaultDir : null,
          timestamp: new Date().toISOString()
        };
        throw err;
      }

      this.lastError = {
        message: err.message,
        code: err.code || 'MOUNT_ERROR',
        hasBackup: !!err.hasBackup,
        backupPath: err.backupPath || null,
        driveLetter: vaultCandidate ? vaultCandidate.driveLetter : null,
        vaultDir: vaultCandidate ? vaultCandidate.vaultDir : null,
        timestamp: new Date().toISOString()
      };
      logger.error(`[UsbVault] Failed to mount vault: ${err.message}`);
      await this.unmountVault({ emergency: true, reason: err.message, preserveError: true });
      throw err;
    }
  }

  /**
   * Unlocks an encrypted pending vault with the user's password.
   */
  async unlockVault(password) {
    if (!password || typeof password !== 'string') {
      throw new Error('Password is required to unlock storage.');
    }
    let candidate = this.pendingVault;
    if (!candidate) {
      candidate = await this.scanForAuthorizedVaultAsync();
    }
    if (!candidate) {
      throw new Error('No encrypted storage drive detected.');
    }
    return this.mountVault(candidate, { encryptionPassword: password });
  }

  /**
   * Enables AES-256-GCM encryption on the currently mounted unencrypted vault.
   */
  enableVaultEncryption(password) {
    if (this.status !== 'MOUNTED' || !this.activeVault) {
      throw new Error('Connect your storage drive before enabling encryption.');
    }
    this._busyOps++;
    try {
      const db = connection.getDb();
      const res = db.enableEncryption(password);
      try {
        const sigData = JSON.parse(fs.readFileSync(this.activeVault.sigPath, 'utf8'));
        sigData.encrypted = true;
        atomicWriteJsonSync(this.activeVault.sigPath, sigData, { minFreeBytes: 64 * 1024 });
      } catch (_) {}
      this._consecutiveMisses = 0;
      logger.info(`[UsbVault] AES-256-GCM encryption enabled on ${this.activeVault.driveLetter}`);
      return { ...res, state: this.getVaultState() };
    } finally {
      this._busyOps = Math.max(0, this._busyOps - 1);
    }
  }

  /**
   * Unmounts the vault, closes database connection, and flushes memory back to clean decoy DB
   */
  async unmountVault({ emergency = false, reason = 'Hardware removed', preserveError = false } = {}) {
    if (this.status === 'LOCKED' && !this.activeVault) return;

    const drive = this.activeVault ? this.activeVault.driveLetter : 'Unknown';
    logger.warn(`[UsbVault] ${emergency ? 'EMERGENCY PULL-TO-LOCK' : 'Safely unmounting'}: ${reason} (Drive: ${drive})`);

    // 1. Immediately close SQLite connection
    try {
      connection.close();
    } catch (err) {
      logger.error(`[UsbVault] Error closing DB connection: ${err.message}`);
    }

    // 2. Wipe active & pending vault state
    const previousVault = this.activeVault;
    this.activeVault = null;
    this.pendingVault = null;
    this.status = 'LOCKED';
    this.lastIntegrity = null;
    if (!preserveError) {
      this.lastError = null;
    }

    // 3. Revert logger to in-memory mode so nothing is written to local PC
    logger.init({ memoryOnly: true });

    // 4. Re-open clean in-memory decoy database with 0 records (Zero PC Footprint)
    try {
      await connection.openDecoy();
      await initialize();
    } catch (err) {
      logger.error(`[UsbVault] Decoy DB initialization notice: ${err.message}`);
    }

    // 5. Emit disconnect event for renderer to reset data to 0
    this.emit('vault:disconnected', {
      emergency,
      reason,
      previousDrive: previousVault ? previousVault.driveLetter : null,
      timestamp: new Date().toISOString()
    });
  }

  /**
   * Start non-blocking watcher loop:
   * - Detects drive disconnection
   * - Detects drive-letter reassignment for the same vaultId
   * - Detects vault swap (different vaultId inserted at same drive letter)
   */
  startWatcher(intervalMs = 400) {
    if (this.watcherTimer) clearInterval(this.watcherTimer);
    this.pollIntervalMs = intervalMs;

    this.watcherTimer = setInterval(async () => {
      if (this.isProcessing || this._busyOps > 0) return;
      this.isProcessing = true;

      try {
        if (this.status === 'MOUNTED' && this.activeVault) {
          let isConnected = false;
          let identityMismatch = false;
          try {
            await fs.promises.access(this.activeVault.dbPath, fs.constants.F_OK);
            await fs.promises.access(this.activeVault.sigPath, fs.constants.F_OK);
            const rawSig = await fs.promises.readFile(this.activeVault.sigPath, 'utf8');
            const sigData = JSON.parse(rawSig);
            if (this.verifySignature(sigData) && sigData.vaultId === this.activeVault.vaultId) {
              isConnected = true;
              this._consecutiveMisses = 0;
            } else {
              identityMismatch = true;
            }
          } catch (_) {
            isConnected = false;
          }

          // Re-check once before unmounting in case an atomic write/rename happened mid-tick
          if (this._busyOps > 0) {
            return;
          }

          if (identityMismatch) {
            this._consecutiveMisses++;
            if (this._consecutiveMisses >= 2) {
              this._consecutiveMisses = 0;
              await this.unmountVault({
                emergency: true,
                reason: 'Active storage drive identity changed or signature invalid'
              });
            }
            return;
          }

          if (!isConnected) {
            this._consecutiveMisses++;
            if (this._consecutiveMisses < 2) {
              return;
            }
            this._consecutiveMisses = 0;
            // Check if the same vaultId reappeared under a different drive letter
            const movedVault = await this.scanForAuthorizedVaultAsync(this.activeVault.vaultId);
            if (movedVault && movedVault.driveRoot !== this.activeVault.driveRoot) {
              logger.info(`[UsbVault] Vault ${this.activeVault.vaultId} relocated from ${this.activeVault.driveLetter} to ${movedVault.driveLetter}`);
              this.activeVault.driveRoot = movedVault.driveRoot;
              this.activeVault.driveLetter = movedVault.driveLetter;
              this.activeVault.vaultDir = movedVault.vaultDir;
              this.activeVault.sigPath = movedVault.sigPath;
              this.activeVault.dbPath = movedVault.dbPath;
              try {
                const db = connection.getDb();
                if (db && db.dbPath) db.dbPath = movedVault.dbPath;
              } catch (_) {}
              this.emit('vault:connected', this.getVaultState());
            } else {
              await this.unmountVault({ emergency: true, reason: 'Physical USB Pen Drive pulled out' });
            }
          }
        } else if (this.status === 'NEEDS_PASSWORD' && this.pendingVault) {
          try {
            await fs.promises.access(this.pendingVault.dbPath, fs.constants.F_OK);
            await fs.promises.access(this.pendingVault.sigPath, fs.constants.F_OK);
          } catch (_) {
            this.pendingVault = null;
            this.status = 'LOCKED';
            this.emit('vault:disconnected', { emergency: true, reason: 'Encrypted USB drive removed before unlock', timestamp: new Date().toISOString() });
          }
        } else if (this.status === 'LOCKED') {
          const detectedVault = await this.scanForAuthorizedVaultAsync();
          if (detectedVault) {
            await this.mountVault(detectedVault);
          }
        }
      } catch (err) {
        logger.error(`[UsbVault Watcher] Error: ${err.message}`);
      } finally {
        this.isProcessing = false;
      }
    }, this.pollIntervalMs);

    logger.info(`[UsbVault] Watcher started (${this.pollIntervalMs}ms non-blocking interval)`);
  }

  stopWatcher() {
    if (this.watcherTimer) {
      clearInterval(this.watcherTimer);
      this.watcherTimer = null;
    }
  }

  /**
   * Creates and initializes a fresh USB Vault on a chosen drive.
   * Refuses to overwrite any existing vault!
   */
  async initializeNewVault(driveLetter, shopName = 'Jwellers Edith', encryptionPassword = null) {
    const driveRoot = normalizeDriveRoot(driveLetter);
    if (!driveRoot) {
      throw new Error(`Invalid drive specified: "${driveLetter}". Please select a valid removable drive.`);
    }

    if (driveRoot.startsWith('C:')) {
      throw new Error('Refusing to create vault on C: drive. Storage must be on a removable drive.');
    }

    if (!fs.existsSync(driveRoot)) {
      throw new Error(`Drive ${driveRoot} is not accessible. Please ensure pen drive is inserted.`);
    }

    if (encryptionPassword !== null && encryptionPassword !== undefined && encryptionPassword !== '') {
      if (typeof encryptionPassword !== 'string' || encryptionPassword.length < 6) {
        throw new Error('Encryption password must be at least 6 characters.');
      }
    }

    const vaultDir = path.join(driveRoot, VAULT_FOLDER);
    const logsDir = path.join(vaultDir, 'logs');
    const backupsDir = path.join(vaultDir, 'backups');
    const sigPath = path.join(vaultDir, VAULT_SIG_FILE);
    const dbPath = path.join(vaultDir, VAULT_DB_FILE);

    // CRITICAL: Never silently overwrite an existing vault or database
    if (fs.existsSync(sigPath) || fs.existsSync(dbPath)) {
      throw new Error(
        `Drive ${driveRoot} already contains an existing Jwellers Edith vault. ` +
        `Refusing to overwrite existing data. Remove the drive or restore/sync instead.`
      );
    }

    const freeBytes = getAvailableBytes(driveRoot);
    if (freeBytes !== null && freeBytes < MIN_VAULT_FREE_BYTES) {
      throw new Error(
        `Insufficient storage space on ${driveRoot}. Available: ${(freeBytes / (1024 * 1024)).toFixed(2)} MB (minimum 5 MB required).`
      );
    }

    // Verify drive is actually writable before creating files
    ensureWritableDir(vaultDir);
    ensureWritableDir(logsDir);
    ensureWritableDir(backupsDir);

    const vaultId = 'vault_' + crypto.randomBytes(8).toString('hex');
    const createdAt = new Date().toISOString();
    const signature = this.generateSignature(vaultId, createdAt);

    const sigPayload = {
      magic: VAULT_MAGIC,
      vaultId,
      shopName,
      createdAt,
      createdByDevice: this.deviceId,
      encrypted: !!encryptionPassword,
      signature,
      version: '1.0'
    };

    atomicWriteJsonSync(sigPath, sigPayload, { minFreeBytes: 64 * 1024 });

    logger.info(`[UsbVault] Initialized signature on ${driveRoot} with ID ${vaultId}`);

    // Auto mount (opens SQLite connection on USB drive & verifies schema; encrypts from byte 1 if password given)
    await this.mountVault({
      driveRoot,
      driveLetter: driveRoot.substring(0, 2),
      vaultDir,
      sigPath,
      dbPath,
      sigData: sigPayload
    }, encryptionPassword ? { encryptionPassword } : {});

    return this.getVaultState();
  }

  /**
   * Mounts a Virtual Test Vault for automated/dev testing without requiring a physical USB
   */
  async mountVirtualTestVault() {
    const virtualRoot = path.join(os.tmpdir(), 'edith_virtual_vault');
    const vaultDir = path.join(virtualRoot, VAULT_FOLDER);
    const logsDir = path.join(vaultDir, 'logs');
    const backupsDir = path.join(vaultDir, 'backups');
    const sigPath = path.join(vaultDir, VAULT_SIG_FILE);
    const dbPath = path.join(vaultDir, VAULT_DB_FILE);

    if (!fs.existsSync(vaultDir)) fs.mkdirSync(vaultDir, { recursive: true });
    if (!fs.existsSync(logsDir)) fs.mkdirSync(logsDir, { recursive: true });
    if (!fs.existsSync(backupsDir)) fs.mkdirSync(backupsDir, { recursive: true });

    const vaultId = 'virtual_test_vault';
    const createdAt = new Date().toISOString();
    const signature = this.generateSignature(vaultId, createdAt);

    const sigPayload = {
      magic: VAULT_MAGIC,
      vaultId,
      shopName: 'Jwellers Edith (Virtual Hardware Vault)',
      createdAt,
      createdByDevice: this.deviceId,
      signature,
      version: '1.0',
      isVirtual: true
    };

    atomicWriteJsonSync(sigPath, sigPayload, { minFreeBytes: 64 * 1024 });

    if (!fs.existsSync(dbPath)) {
      await initialize(dbPath);
    }

    await this.mountVault({
      driveRoot: virtualRoot,
      driveLetter: 'VIRTUAL',
      vaultDir,
      sigPath,
      dbPath,
      sigData: sigPayload
    });

    logger.info('[UsbVault] Virtual Test Vault mounted successfully with demo records.');
    return this.getVaultState();
  }

  /**
   * Safely clones active vault to a secondary Pen Drive:
   * - Validates target drive access, write permission, and free space
   * - Blocks accidental overwrite of a DIFFERENT vault unless explicitly allowed
   * - Creates verified pre-clone backup of target before replacing
   * - Writes both DB and signature atomically with fsync + SHA-256 verification
   */
  async cloneVaultToDrive(targetDriveLetter, options = {}) {
    if (this.status !== 'MOUNTED' || !this.activeVault) {
      throw new Error('Active storage drive must be connected before creating a mirror copy.');
    }

    const targetRoot = normalizeDriveRoot(targetDriveLetter);
    if (!targetRoot) {
      throw new Error(`Invalid destination drive specified: "${targetDriveLetter}".`);
    }

    if (targetRoot.startsWith('C:')) {
      throw new Error('Target drive cannot be the PC local C: drive.');
    }

    if (targetRoot === this.activeVault.driveRoot) {
      throw new Error('Target drive cannot be the currently active storage drive.');
    }

    if (!fs.existsSync(targetRoot)) {
      throw new Error(`Target drive ${targetRoot} does not exist or is not connected.`);
    }

    const targetVaultDir = path.join(targetRoot, VAULT_FOLDER);
    const targetLogsDir = path.join(targetVaultDir, 'logs');
    const targetBackupsDir = path.join(targetVaultDir, 'backups');
    const targetSigPath = path.join(targetVaultDir, VAULT_SIG_FILE);
    const targetDbPath = path.join(targetVaultDir, VAULT_DB_FILE);

    ensureWritableDir(targetVaultDir);
    ensureWritableDir(targetLogsDir);
    ensureWritableDir(targetBackupsDir);

    // Protect against accidentally overwriting a DIFFERENT vault/account
    if (fs.existsSync(targetSigPath) && !options.allowOverwriteDifferentVault) {
      try {
        const targetSig = JSON.parse(fs.readFileSync(targetSigPath, 'utf8'));
        if (targetSig && targetSig.vaultId && targetSig.vaultId !== this.activeVault.vaultId) {
          throw new Error(
            `Target drive ${targetRoot} contains a DIFFERENT vault (${targetSig.vaultId}). ` +
            `Use Two-Way Sync or confirm overwrite explicitly to prevent losing records.`
          );
        }
      } catch (err) {
        if (err.message.includes('DIFFERENT vault')) throw err;
      }
    }

    // Flush active database strictly before copying
    const dbInstance = connection.getDb();
    if (dbInstance && typeof dbInstance.flushSync === 'function') {
      dbInstance.flushSync({ strict: true });
    }

    const srcDbBuf = fs.readFileSync(this.activeVault.dbPath);
    const srcSigBuf = fs.readFileSync(this.activeVault.sigPath);

    const requiredBytes = Math.max((srcDbBuf.length + srcSigBuf.length) * 3, 2 * 1024 * 1024);
    const freeBytes = getAvailableBytes(targetRoot);
    if (freeBytes !== null && freeBytes < requiredBytes) {
      throw new Error(
        `Insufficient space on ${targetRoot}. Available: ${(freeBytes / (1024 * 1024)).toFixed(2)} MB, required: ${(requiredBytes / (1024 * 1024)).toFixed(2)} MB.`
      );
    }

    // Pre-clone safety backup of existing target DB if present and valid
    let preCloneBackupPath = null;
    if (fs.existsSync(targetDbPath) && isValidVaultPayloadFile(targetDbPath)) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const safetyDir = path.join(targetBackupsDir, `pre_clone_${stamp}`);
      fs.mkdirSync(safetyDir, { recursive: true });
      preCloneBackupPath = path.join(safetyDir, VAULT_DB_FILE);
      atomicWriteBufferSync(preCloneBackupPath, fs.readFileSync(targetDbPath), {
        verifyFile: isValidVaultPayloadFile
      });
    }

    // Atomic verified writes to target drive
    const dbWriteRes = atomicWriteBufferSync(targetDbPath, srcDbBuf, {
      backupPath: `${targetDbPath}.bak`,
      verifyFile: isValidVaultPayloadFile,
      shouldBackup: isValidVaultPayloadFile
    });

    atomicWriteBufferSync(targetSigPath, srcSigBuf, {
      verifyFile: (tmpPath) => {
        try {
          const parsed = JSON.parse(fs.readFileSync(tmpPath, 'utf8'));
          return this.verifySignature(parsed);
        } catch (_) {
          return false;
        }
      }
    });

    // Final independent SHA-256 read-back verification
    const srcHash = sha256File(this.activeVault.dbPath);
    const dstHash = sha256File(targetDbPath);
    if (srcHash !== dstHash || dstHash !== dbWriteRes.sha256) {
      throw new Error('Integrity verification failed: Cloned database checksum mismatch.');
    }

    logger.info(`[UsbVault] Mirror copy verified to ${targetRoot} (SHA256: ${srcHash})`);

    return {
      success: true,
      sourceDrive: this.activeVault.driveLetter,
      targetDrive: targetRoot.substring(0, 2),
      sha256: srcHash,
      preCloneBackupPath,
      timestamp: new Date().toISOString()
    };
  }

  /**
   * Recovers a vault database from .db.bak or a verified snapshot, archiving the corrupted file first.
   */
  async recoverVaultFromBackup(driveOrVaultDir, backupPath = null) {
    let vaultDir = null;
    if (driveOrVaultDir && fs.existsSync(driveOrVaultDir) && path.basename(driveOrVaultDir) === VAULT_FOLDER) {
      vaultDir = driveOrVaultDir;
    } else if (this.activeVault && !driveOrVaultDir) {
      vaultDir = this.activeVault.vaultDir;
    } else {
      const root = normalizeDriveRoot(driveOrVaultDir);
      if (!root) throw new Error('Invalid drive specified for recovery.');
      vaultDir = path.join(root, VAULT_FOLDER);
    }

    const dbPath = path.join(vaultDir, VAULT_DB_FILE);
    const sigPath = path.join(vaultDir, VAULT_SIG_FILE);
    const bm = new BackupManager();

    let candidatePath = backupPath;
    if (!candidatePath) {
      const bakPath = `${dbPath}.bak`;
      if (fs.existsSync(bakPath) && isValidSqliteHeader(bakPath)) {
        candidatePath = bakPath;
      } else {
        const latest = bm.findLatestValidBackup(vaultDir);
        if (latest) candidatePath = latest.path;
      }
    }

    if (!candidatePath || !fs.existsSync(candidatePath)) {
      throw new Error('No valid backup copy found to recover from.');
    }

    const verification = await bm.verifyBackupAsync(candidatePath);
    if (!verification.valid) {
      throw new Error(`Selected recovery backup failed integrity check: ${verification.error}`);
    }

    // Close active connection if recovering the currently mounted vault
    if (this.activeVault && this.activeVault.vaultDir === vaultDir) {
      connection.close();
      this.status = 'LOCKED';
    }

    // Archive existing DB (never destroy evidence of corruption)
    let archivedPath = null;
    if (fs.existsSync(dbPath)) {
      archivedPath = `${dbPath}.corrupted_${Date.now()}`;
      fs.copyFileSync(dbPath, archivedPath);
    }

    const recoverBuf = fs.readFileSync(candidatePath);
    atomicWriteBufferSync(dbPath, recoverBuf, {
      verifyFile: isValidSqliteHeader
    });

    // Attempt re-mount if valid signature exists
    if (fs.existsSync(sigPath)) {
      const sigData = JSON.parse(fs.readFileSync(sigPath, 'utf8'));
      if (this.verifySignature(sigData)) {
        await this.mountVault(this._buildCandidate(path.dirname(vaultDir), sigData));
      }
    }

    logger.info(`[UsbVault] Recovered vault from ${candidatePath} (archived old DB to ${archivedPath || 'none'})`);
    return {
      success: true,
      recoveredFrom: candidatePath,
      archivedCorruptedDb: archivedPath,
      sha256: verification.fileHash
    };
  }

  /**
   * Runs a live integrity report on the currently active database.
   */
  getIntegrityReport() {
    if (this.status !== 'MOUNTED' || !this.activeVault) {
      return { ok: false, mounted: false, error: 'No storage drive is currently connected.' };
    }
    const db = connection.getDb();
    const report = typeof db.checkIntegrity === 'function' ? db.checkIntegrity() : { ok: true, integrityCheck: 'ok' };
    this.lastIntegrity = report;
    return {
      ...report,
      mounted: true,
      driveLetter: this.activeVault.driveLetter,
      vaultId: this.activeVault.vaultId,
      freeSpaceBytes: getAvailableBytes(this.activeVault.driveRoot),
      recoveredTempFiles: this.recoveredTempFiles
    };
  }

  /**
   * Lists all available target drives for setup, cloning, or two-way sync
   */
  listTargetDrives() {
    const drives = this.getCandidateDriveRoots();
    return drives.map(driveRoot => {
      const driveLetter = driveRoot.substring(0, 2);
      const vaultDir = path.join(driveRoot, VAULT_FOLDER);
      const sigPath = path.join(vaultDir, VAULT_SIG_FILE);
      const hasVault = fs.existsSync(sigPath);
      const isActive = this.activeVault && this.activeVault.driveRoot === driveRoot;
      let vaultId = null;
      let shopName = null;
      if (hasVault) {
        try {
          const parsed = JSON.parse(fs.readFileSync(sigPath, 'utf8'));
          if (this.verifySignature(parsed)) {
            vaultId = parsed.vaultId;
            shopName = parsed.shopName || null;
          }
        } catch (_) {}
      }

      const freeSpaceBytes = getAvailableBytes(driveRoot);
      const label = `Removable Drive (${driveLetter})`;
      return {
        driveRoot,
        driveLetter,
        hasVault,
        isActive,
        vaultId,
        shopName,
        freeSpaceBytes,
        label
      };
    });
  }

  /**
   * Returns sanitized vault state for UI
   */
  getVaultState() {
    let dbSize = 0;
    let freeSpaceBytes = null;
    let lastSaveError = null;
    let isEncrypted = false;
    if (this.status === 'MOUNTED' && this.activeVault) {
      if (fs.existsSync(this.activeVault.dbPath)) {
        try {
          dbSize = fs.statSync(this.activeVault.dbPath).size;
          isEncrypted = isEncryptedFile(this.activeVault.dbPath);
        } catch (_) {}
      }
      freeSpaceBytes = getAvailableBytes(this.activeVault.driveRoot);
      try {
        const db = connection.getDb();
        lastSaveError = db && db.lastSaveError ? db.lastSaveError : null;
        if (db && db.isEncrypted) isEncrypted = true;
      } catch (_) {}
    } else if (this.status === 'NEEDS_PASSWORD' && this.pendingVault) {
      isEncrypted = true;
      if (fs.existsSync(this.pendingVault.dbPath)) {
        try { dbSize = fs.statSync(this.pendingVault.dbPath).size; } catch (_) {}
      }
    }

    return {
      status: this.status, // 'MOUNTED' | 'NEEDS_PASSWORD' | 'LOCKED'
      isLocked: this.status !== 'MOUNTED',
      needsPassword: this.status === 'NEEDS_PASSWORD',
      isEncrypted,
      driveLetter: this.activeVault ? this.activeVault.driveLetter : (this.pendingVault ? this.pendingVault.driveLetter : null),
      vaultDir: this.activeVault ? this.activeVault.vaultDir : null,
      vaultId: this.activeVault ? this.activeVault.vaultId : (this.pendingVault?.sigData?.vaultId || null),
      deviceId: this.deviceId,
      mountedAt: this.activeVault ? this.activeVault.mountedAt : null,
      dbSizeFormatted: `${(dbSize / 1024).toFixed(1)} KB`,
      freeSpaceBytes,
      freeSpaceFormatted: freeSpaceBytes !== null ? `${(freeSpaceBytes / (1024 * 1024)).toFixed(1)} MB` : 'Unknown',
      integrityStatus: this.lastIntegrity ? (this.lastIntegrity.ok ? 'ok' : 'warning') : 'unknown',
      lastBackupAt: this.lastBackupAt,
      lastSyncAt: this.lastSyncAt,
      lastSaveError,
      lastError: this.lastError,
      recoveredTempFiles: this.recoveredTempFiles,
      zeroPcFootprint: true,
      offlineOnly: true
    };
  }
}

const usbVaultService = new UsbVaultService();
module.exports = usbVaultService;
