/**
 * One-Click Legacy Local Database Importer
 *
 * Safely migrates an older local Jwellers Edith SQLite database (v1..v8)
 * onto an authorized Pendrive Vault:
 * 1. Inspects source DB read-only (valid SQLite header, integrity check, pre-migration counts)
 * 2. Creates a verified safety backup of the original file (never touches original first)
 * 3. Stages schema initialization & migrations (up to v8) on an isolated temp copy
 * 4. Verifies PRAGMA integrity_check + zero record loss (post-counts >= pre-counts)
 * 5. Writes atomically (AES-256-GCM encrypted if password supplied) + .vault_sig to pendrive
 * 6. Re-opens and independently verifies the written target file
 * 7. ONLY AFTER 100% verification succeeds: optionally removes the old PC copy
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const initSqlJs = require('sql.js');
const BackupManager = require('../database/backup_manager');
const MigrationManager = require('../database/migration_manager');
const connection = require('../database/connection');
const { initialize } = require('../database/init');
const usbVaultService = require('./usb_vault.service');
const logger = require('../logging/logger');
const {
  isValidSqliteHeader,
  ensureWritableDir,
  getAvailableBytes,
  atomicWriteBufferSync,
  atomicWriteJsonSync,
  sha256File
} = require('../utils/safe_fs');
const {
  encryptBuffer,
  decryptBuffer,
  isEncryptedFile,
  isValidVaultPayloadFile
} = require('../security/vault_crypto');

const TRACKED_TABLES = [
  'users', 'customers', 'suppliers', 'products',
  'bills', 'bill_items', 'payments', 'khata_transactions',
  'girvi_loans', 'girvi_transactions'
];

const MIN_IMPORT_FREE_BYTES = 10 * 1024 * 1024; // 10 MB safety buffer

function normalizeTargetRoot(targetDriveOrRoot) {
  if (!targetDriveOrRoot || typeof targetDriveOrRoot !== 'string') return null;
  const trimmed = targetDriveOrRoot.trim();
  const winMatch = trimmed.match(/^([A-Za-z]):?([\\\/]?)$/);
  if (winMatch) {
    const letter = winMatch[1].toUpperCase();
    if (letter === 'C') return null; // Never allow importing onto C: as a vault
    return `${letter}:\\`;
  }
  // Allow explicit directory path for automated isolated tests
  if (path.isAbsolute(trimmed) && fs.existsSync(trimmed) && fs.statSync(trimmed).isDirectory()) {
    return trimmed;
  }
  return null;
}

async function inspectSqliteCounts(dbFilePath) {
  if (!fs.existsSync(dbFilePath)) {
    throw new Error(`Database file not found: ${dbFilePath}`);
  }
  if (!isValidSqliteHeader(dbFilePath)) {
    throw new Error(`Selected file is not a valid SQLite database: ${dbFilePath}`);
  }

  const SQL = await initSqlJs();
  const db = new SQL.Database(fs.readFileSync(dbFilePath));
  try {
    const icRes = db.exec('PRAGMA integrity_check');
    const ic = icRes && icRes[0] && icRes[0].values && icRes[0].values[0]
      ? String(icRes[0].values[0][0])
      : 'error';
    if (ic !== 'ok') {
      throw new Error(`Source database failed integrity check: ${ic}`);
    }

    const counts = {};
    for (const tbl of TRACKED_TABLES) {
      try {
        const res = db.exec(`SELECT COUNT(*) FROM ${tbl}`);
        counts[tbl] = res && res[0] && res[0].values && res[0].values[0] ? Number(res[0].values[0][0]) : 0;
      } catch (_) {
        counts[tbl] = 0;
      }
    }

    let schemaVersion = 0;
    try {
      const sv = db.exec('SELECT schema_version FROM app_settings WHERE id = 1');
      if (sv && sv[0] && sv[0].values && sv[0].values[0]) {
        schemaVersion = Number(sv[0].values[0][0]) || 0;
      }
    } catch (_) {}

    let shopName = 'Jwellers Edith';
    try {
      const sn = db.exec('SELECT shop_name FROM shop_settings WHERE id = 1');
      if (sn && sn[0] && sn[0].values && sn[0].values[0] && sn[0].values[0][0]) {
        shopName = String(sn[0].values[0][0]);
      }
    } catch (_) {}

    return {
      path: dbFilePath,
      fileSize: fs.statSync(dbFilePath).size,
      sha256: sha256File(dbFilePath),
      schemaVersion,
      shopName,
      integrityCheck: ic,
      counts
    };
  } finally {
    db.close();
  }
}

class LegacyImportService {
  /**
   * Scans standard legacy local-storage paths read-only for older Jwellers Edith databases.
   */
  async detectLegacyDatabases() {
    const appData = process.env.APPDATA || '';
    const candidates = [
      path.join(appData, 'jwellers-edith', 'data', 'jwellers_edith.db'),
      path.join(appData, 'jwellers-edith', 'jewellery.db'),
      path.join(process.cwd(), 'database', 'jewellery.db'),
      'D:\\jwelles edith\\database\\jewellery.db',
      'D:\\jwelles edith\\test_appdata\\jwellers-edith\\data\\jwellers_edith.db'
    ];

    const seen = new Set();
    const found = [];

    for (const candidate of candidates) {
      if (!candidate) continue;
      const norm = path.resolve(candidate).toLowerCase();
      if (seen.has(norm)) continue;
      seen.add(norm);

      if (!fs.existsSync(candidate)) continue;
      try {
        const info = await inspectSqliteCounts(candidate);
        found.push({
          ...info,
          valid: true
        });
      } catch (err) {
        found.push({
          path: candidate,
          valid: false,
          error: err.message
        });
      }
    }

    return found;
  }

  /**
   * Migrates a legacy .db file safely onto a target pendrive vault.
   */
  async importLegacyDatabase({
    sourceDbPath,
    targetDrive,
    shopName = null,
    encryptionPassword = null,
    removeOriginal = false,
    allowOverwriteExisting = false
  } = {}) {
    if (!sourceDbPath || !fs.existsSync(sourceDbPath)) {
      throw new Error('Please select a valid legacy .db file.');
    }

    const targetRoot = normalizeTargetRoot(targetDrive);
    if (!targetRoot) {
      throw new Error(`Invalid target storage drive "${targetDrive}". Choose a removable drive (not C:).`);
    }

    if (encryptionPassword !== null && encryptionPassword !== undefined && encryptionPassword !== '') {
      if (typeof encryptionPassword !== 'string' || encryptionPassword.length < 6) {
        throw new Error('Encryption password must be at least 6 characters.');
      }
    }

    const vaultDir = path.join(targetRoot, '.jwellers_vault');
    const logsDir = path.join(vaultDir, 'logs');
    const backupsDir = path.join(vaultDir, 'backups');
    const targetSigPath = path.join(vaultDir, '.vault_sig');
    const targetDbPath = path.join(vaultDir, 'jwellers_edith.db');

    // Never silently overwrite an existing vault
    if ((fs.existsSync(targetSigPath) || fs.existsSync(targetDbPath)) && !allowOverwriteExisting) {
      throw new Error(
        `Target drive ${targetRoot} already contains an existing Jwellers Edith vault. ` +
        `Refusing to overwrite existing data.`
      );
    }

    // 1. Inspect source DB read-only & verify integrity
    const preInfo = await inspectSqliteCounts(sourceDbPath);
    const resolvedShopName = shopName || preInfo.shopName || 'Jwellers Edith';

    // 2. Verify target drive space & write permission
    const freeBytes = getAvailableBytes(targetRoot);
    const minNeeded = Math.max(preInfo.fileSize * 4, MIN_IMPORT_FREE_BYTES);
    if (freeBytes !== null && freeBytes < minNeeded) {
      throw new Error(
        `Insufficient space on ${targetRoot}. Available: ${(freeBytes / (1024 * 1024)).toFixed(2)} MB, required: ${(minNeeded / (1024 * 1024)).toFixed(2)} MB.`
      );
    }
    ensureWritableDir(vaultDir);
    ensureWritableDir(logsDir);
    ensureWritableDir(backupsDir);

    const existingVaultPresent = fs.existsSync(targetDbPath) || fs.existsSync(targetSigPath);
    const activeVault = usbVaultService.activeVault;
    const replacingActiveVault = !!(
      activeVault &&
      path.resolve(activeVault.driveRoot).toLowerCase() === path.resolve(targetRoot).toLowerCase()
    );

    // Pause USB watcher during staging & atomic replace so no false pull-to-lock fires
    usbVaultService._busyOps = (usbVaultService._busyOps || 0) + 1;

    // 3. Create verified safety backup of the original source DB (+ existing target vault if overwriting)
    const safetyBackup = BackupManager.createFileSafetyBackup(sourceDbPath, backupsDir, 'pre_import_original');
    if (!safetyBackup) {
      usbVaultService._busyOps = Math.max(0, usbVaultService._busyOps - 1);
      throw new Error('Failed to create verified pre-import safety backup of source database.');
    }
    let existingVaultBackup = null;
    if (existingVaultPresent && fs.existsSync(targetDbPath)) {
      existingVaultBackup = BackupManager.createFileSafetyBackup(targetDbPath, backupsDir, 'pre_import_existing_vault');
    }

    // 4. Stage migration on an isolated temp copy (never mutates original!)
    const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'je_legacy_stage_'));
    const stagedDbPath = path.join(stagingDir, 'staged_import.db');
    fs.copyFileSync(sourceDbPath, stagedDbPath);

    // Preserve currently mounted connection path & encryption key context before staging
    const prevPath = connection.getPath();
    const wasDecoy = connection.isDecoy();
    let savedKeyCtx = null;
    try {
      const liveDb = connection.getDb();
      if (liveDb && liveDb._encryptionKeyCtx) {
        savedKeyCtx = {
          key: Buffer.from(liveDb._encryptionKeyCtx.key),
          salt: Buffer.from(liveDb._encryptionKeyCtx.salt)
        };
      }
    } catch (_) {}

    let importCommitted = false;
    let committedSig = null;

    try {
      // Open staged DB and run full schema init + migrations to v8
      await connection.open(stagedDbPath);
      await initialize(stagedDbPath);
      const stagedDb = connection.getDb();

      // Ensure migrations are at v8 and integrity passes
      const postIntegrity = stagedDb.checkIntegrity();
      if (!postIntegrity.ok) {
        throw new Error(`Post-migration integrity check failed: ${postIntegrity.integrityCheck}`);
      }

      // Flush strictly to staged file
      stagedDb.flushSync({ strict: true });

      const postSchemaRow = stagedDb.prepare('SELECT schema_version FROM app_settings WHERE id = 1').get();
      const postSchemaVersion = postSchemaRow ? Number(postSchemaRow.schema_version) : 8;
      connection.close();

      // 5. Compare pre-migration vs post-migration record counts (zero silent loss!)
      const postInfo = await inspectSqliteCounts(stagedDbPath);
      for (const tbl of TRACKED_TABLES) {
        if ((postInfo.counts[tbl] || 0) < (preInfo.counts[tbl] || 0)) {
          throw new Error(
            `Verification aborted: table '${tbl}' lost records during migration (${preInfo.counts[tbl]} -> ${postInfo.counts[tbl]}). Original file untouched.`
          );
        }
      }

      // 6. Prepare final bytes (AES-256-GCM encrypted if password supplied)
      const plainBytes = fs.readFileSync(stagedDbPath);
      const finalBytes = encryptionPassword
        ? encryptBuffer(plainBytes, encryptionPassword)
        : plainBytes;

      // 7. Write DB + .vault_sig atomically to target pendrive
      const writeRes = atomicWriteBufferSync(targetDbPath, finalBytes, {
        backupPath: `${targetDbPath}.bak`,
        verifyFile: isValidVaultPayloadFile,
        shouldBackup: isValidVaultPayloadFile
      });

      const vaultId = 'vault_' + crypto.randomBytes(8).toString('hex');
      const createdAt = new Date().toISOString();
      const sigPayload = {
        magic: 'EDITH_VAULT_V1',
        vaultId,
        shopName: resolvedShopName,
        createdAt,
        createdByDevice: usbVaultService.deviceId,
        encrypted: !!encryptionPassword,
        migratedFromSchema: preInfo.schemaVersion,
        signature: usbVaultService.generateSignature(vaultId, createdAt),
        version: '1.0'
      };
      atomicWriteJsonSync(targetSigPath, sigPayload, { minFreeBytes: 64 * 1024 });

      // 8. Independent read-back verification in memory (never writes decrypted plaintext to disk!)
      const writtenBuf = fs.readFileSync(targetDbPath);
      const verifyPlainBuf = encryptionPassword
        ? decryptBuffer(writtenBuf, encryptionPassword)
        : writtenBuf;
      const SQLVerify = await initSqlJs();
      const verifyDb = new SQLVerify.Database(verifyPlainBuf);
      const readbackCounts = {};
      try {
        const icRes = verifyDb.exec('PRAGMA integrity_check');
        const ic = icRes && icRes[0] && icRes[0].values && icRes[0].values[0]
          ? String(icRes[0].values[0][0])
          : 'error';
        if (ic !== 'ok') {
          throw new Error(`Read-back integrity check failed: ${ic}`);
        }
        for (const tbl of TRACKED_TABLES) {
          try {
            const res = verifyDb.exec(`SELECT COUNT(*) FROM ${tbl}`);
            readbackCounts[tbl] = res && res[0] && res[0].values && res[0].values[0] ? Number(res[0].values[0][0]) : 0;
          } catch (_) {
            readbackCounts[tbl] = 0;
          }
          if (readbackCounts[tbl] !== postInfo.counts[tbl]) {
            throw new Error(`Read-back verification mismatch on table '${tbl}'. Original file untouched.`);
          }
        }
      } finally {
        verifyDb.close();
      }
      const readbackInfo = { counts: readbackCounts };
      importCommitted = true;
      committedSig = sigPayload;

      // 9. Remove original PC copy ONLY after 100% independent verification succeeded!
      let originalRemoved = false;
      if (removeOriginal) {
        try {
          // Overwrite with zeroes once before unlinking for cleaner removal
          const origSize = fs.statSync(sourceDbPath).size;
          const zeroBuf = Buffer.alloc(Math.min(origSize, 65536), 0);
          const fd = fs.openSync(sourceDbPath, 'r+');
          let offset = 0;
          while (offset < origSize) {
            const len = Math.min(zeroBuf.length, origSize - offset);
            fs.writeSync(fd, zeroBuf, 0, len, offset);
            offset += len;
          }
          fs.fsyncSync(fd);
          fs.closeSync(fd);
          fs.unlinkSync(sourceDbPath);
          originalRemoved = true;
        } catch (remErr) {
          logger.warn(`[LegacyImport] Could not remove original file: ${remErr.message}`);
        }
      }

      logger.info(`[LegacyImport] Imported ${sourceDbPath} -> ${targetDbPath} (schema v${preInfo.schemaVersion} -> v${postSchemaVersion}, encrypted: ${!!encryptionPassword}, removedOriginal: ${originalRemoved}, replacedActive: ${replacingActiveVault})`);

      return {
        success: true,
        vaultId,
        targetDrive: targetRoot,
        targetDbPath,
        encrypted: !!encryptionPassword,
        replacedExisting: existingVaultPresent,
        replacedActiveVault: replacingActiveVault,
        preSchemaVersion: preInfo.schemaVersion,
        postSchemaVersion,
        recordCounts: readbackInfo.counts,
        sha256: writeRes.sha256,
        safetyBackupPath: safetyBackup.path,
        existingVaultBackupPath: existingVaultBackup ? existingVaultBackup.path : null,
        originalRemoved
      };
    } finally {
      try { connection.close(); } catch (_) {}
      try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch (_) {}
      // Restore or remount connection cleanly
      try {
        if (importCommitted && replacingActiveVault && committedSig) {
          const driveLetter = path.parse(targetRoot).root.replace(/[\\\/]+$/, '');
          const candidate = {
            driveRoot: targetRoot,
            driveLetter,
            vaultDir,
            sigPath: targetSigPath,
            dbPath: targetDbPath,
            sigData: committedSig
          };
          usbVaultService.status = 'LOCKED';
          usbVaultService.activeVault = null;
          usbVaultService.pendingVault = null;
          await usbVaultService.mountVault(candidate, encryptionPassword ? { encryptionPassword } : {});
          if (savedKeyCtx) {
            savedKeyCtx.key.fill(0);
            savedKeyCtx.salt.fill(0);
            savedKeyCtx = null;
          }
        } else if (wasDecoy || !prevPath || prevPath === ':memory:') {
          await connection.openDecoy();
          await initialize();
        } else if (fs.existsSync(prevPath)) {
          await connection.open(prevPath, savedKeyCtx ? { encryptionKeyCtx: savedKeyCtx } : {});
          savedKeyCtx = null; // ownership transferred to live connection
        }
      } catch (_) {}
      if (savedKeyCtx) {
        savedKeyCtx.key.fill(0);
        savedKeyCtx.salt.fill(0);
      }
      usbVaultService._consecutiveMisses = 0;
      usbVaultService._busyOps = Math.max(0, usbVaultService._busyOps - 1);
    }
  }
}

module.exports = new LegacyImportService();
