const { ipcMain, app, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const usbVaultService = require('../../services/usb_vault.service');
const vaultSyncService = require('../../services/vault_sync.service');
const legacyImportService = require('../../services/legacy_import.service');
const BackupManager = require('../../database/backup_manager');
const connection = require('../../database/connection');
const logger = require('../../logging/logger');

function resolveTargetDbPath(targetDriveOrPath) {
  if (!targetDriveOrPath || typeof targetDriveOrPath !== 'string') {
    throw new Error('Target drive or database path is required.');
  }
  const trimmed = targetDriveOrPath.trim();
  const match = trimmed.match(/^([A-Za-z]):?([\\\/]?)$/);
  if (match) {
    const letter = match[1].toUpperCase();
    if (letter === 'C') {
      throw new Error('Refusing to sync with local C: drive. Select a removable USB drive.');
    }
    return path.join(`${letter}:\\`, '.jwellers_vault', 'jwellers_edith.db');
  }
  return trimmed;
}

function registerVaultIpc() {
  // Get current vault status
  ipcMain.handle('vault:status', async () => {
    return usbVaultService.getVaultState();
  });

  // List candidate/target removable drives
  ipcMain.handle('vault:listDrives', async () => {
    return usbVaultService.listTargetDrives();
  });

  // Initialize a fresh vault on a specified drive (refuses to overwrite existing vault)
  ipcMain.handle('vault:init', async (event, { driveLetter, shopName, encryptionPassword } = {}) => {
    try {
      const state = await usbVaultService.initializeNewVault(driveLetter, shopName, encryptionPassword || null);
      return { success: true, state };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Unlock an AES-256-GCM encrypted storage drive
  ipcMain.handle('vault:unlock', async (event, { password } = {}) => {
    try {
      const state = await usbVaultService.unlockVault(password);
      return { success: true, state };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Enable AES-256-GCM encryption on the currently mounted unencrypted drive
  ipcMain.handle('vault:enableEncryption', async (event, { password } = {}) => {
    try {
      const result = usbVaultService.enableVaultEncryption(password);
      return { success: true, ...result };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Detect legacy local databases read-only
  ipcMain.handle('vault:detectLegacy', async () => {
    try {
      const databases = await legacyImportService.detectLegacyDatabases();
      return { success: true, databases };
    } catch (err) {
      return { success: false, error: err.message, databases: [] };
    }
  });

  // Open file picker to browse for a legacy .db file
  ipcMain.handle('vault:pickLegacyDb', async () => {
    try {
      const res = await dialog.showOpenDialog({
        title: 'Select Legacy Jwellers Edith Database (.db)',
        filters: [{ name: 'SQLite Database', extensions: ['db', 'sqlite', 'sqlite3'] }],
        properties: ['openFile']
      });
      if (res.canceled || !res.filePaths || res.filePaths.length === 0) {
        return { success: false, canceled: true };
      }
      return { success: true, filePath: res.filePaths[0] };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Import, migrate to v8, verify, and transfer a legacy .db safely onto a pendrive vault
  ipcMain.handle('vault:importLegacy', async (event, payload = {}) => {
    try {
      const result = await legacyImportService.importLegacyDatabase(payload);
      return { success: true, result };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Mount a Virtual Test Vault (dev/test only — disabled in packaged production builds)
  ipcMain.handle('vault:mountVirtual', async () => {
    if (app && app.isPackaged) {
      return { success: false, error: 'Virtual test mode is disabled in production builds.' };
    }
    try {
      const state = await usbVaultService.mountVirtualTestVault();
      return { success: true, state };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // 1-Click Clone to 2nd Pen Drive (verified, pre-clone backup, cross-vault guard)
  ipcMain.handle('vault:clone', async (event, payload = {}) => {
    try {
      const drive = payload.targetDrive || payload.targetDriveLetter;
      const result = await usbVaultService.cloneVaultToDrive(drive, {
        allowOverwriteDifferentVault: !!payload.allowOverwriteDifferentVault
      });
      return { success: true, result };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Live SQLite integrity check + FK check + space/error report
  ipcMain.handle('vault:integrityCheck', async () => {
    try {
      return { success: true, report: usbVaultService.getIntegrityReport() };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // List manifest-verified backups on active vault (or specified drive)
  ipcMain.handle('vault:listBackups', async (event, payload = {}) => {
    try {
      const state = usbVaultService.getVaultState();
      const vaultDir = payload.vaultDir || state.vaultDir;
      if (!vaultDir) return { success: true, backups: [] };
      const bm = new BackupManager();
      return { success: true, backups: bm.listBackupsWithManifests(path.join(vaultDir, 'backups')) };
    } catch (err) {
      return { success: false, error: err.message, backups: [] };
    }
  });

  // Recover vault database from .bak or verified backup snapshot
  ipcMain.handle('vault:recover', async (event, payload = {}) => {
    try {
      const res = await usbVaultService.recoverVaultFromBackup(payload.driveLetter, payload.backupPath || null);
      return { success: true, result: res, state: usbVaultService.getVaultState() };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Preview two-way sync between active vault and another drive's vault (supports encrypted drives!)
  ipcMain.handle('vault:syncPreview', async (event, payload = {}) => {
    try {
      const state = usbVaultService.getVaultState();
      if (state.isLocked || !state.vaultDir) {
        throw new Error('Connect your primary storage drive before previewing sync.');
      }
      const activeDbPath = path.join(state.vaultDir, 'jwellers_edith.db');
      const targetDbPath = resolveTargetDbPath(payload.targetDrive || payload.targetDbPath);

      const db = connection.getDb();
      if (db && typeof db.flushSync === 'function') {
        db.flushSync({ strict: true });
      }

      const localKeyCtx = db && db._encryptionKeyCtx
        ? { key: Buffer.from(db._encryptionKeyCtx.key), salt: Buffer.from(db._encryptionKeyCtx.salt) }
        : null;

      const preview = await vaultSyncService.previewSync(activeDbPath, targetDbPath, {
        allowCrossVault: !!payload.allowCrossVault,
        localKeyCtx,
        remotePassword: payload.remotePassword || null
      });
      return { success: true, preview };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Execute transactional two-way sync with pre-sync safety backups & per-record conflict decisions
  ipcMain.handle('vault:syncExecute', async (event, payload = {}) => {
    const state = usbVaultService.getVaultState();
    if (state.isLocked || !state.vaultDir) {
      return { success: false, error: 'Connect your primary storage drive before syncing.' };
    }
    const activeDbPath = path.join(state.vaultDir, 'jwellers_edith.db');
    let reopened = false;
    let savedKeyCtx = null;

    try {
      const targetDbPath = resolveTargetDbPath(payload.targetDrive || payload.targetDbPath);
      if (!fs.existsSync(targetDbPath)) {
        throw new Error(`No vault database found at ${targetDbPath}. Create a mirror copy first.`);
      }

      const db = connection.getDb();
      if (db && typeof db.flushSync === 'function') {
        db.flushSync({ strict: true });
      }
      // Clone encryption key context before close() wipes the active one
      if (db && db._encryptionKeyCtx) {
        savedKeyCtx = {
          key: Buffer.from(db._encryptionKeyCtx.key),
          salt: Buffer.from(db._encryptionKeyCtx.salt)
        };
      }
      connection.close();

      const result = await vaultSyncService.executeSync(activeDbPath, targetDbPath, {
        conflictPolicy: payload.conflictPolicy || 'skip',
        conflictDecisions: payload.conflictDecisions || null,
        allowCrossVault: !!payload.allowCrossVault,
        localKeyCtx: savedKeyCtx,
        remotePassword: payload.remotePassword || null
      });

      await connection.open(activeDbPath, savedKeyCtx ? { encryptionKeyCtx: savedKeyCtx } : {});
      savedKeyCtx = null; // ownership transferred to live DB
      reopened = true;
      usbVaultService.lastSyncAt = result.timestamp;
      usbVaultService.lastIntegrity = connection.getDb().checkIntegrity();
      usbVaultService.emit('vault:connected', usbVaultService.getVaultState());

      return { success: true, result, state: usbVaultService.getVaultState() };
    } catch (err) {
      if (!reopened) {
        try {
          await connection.open(activeDbPath, savedKeyCtx ? { encryptionKeyCtx: savedKeyCtx } : {});
          savedKeyCtx = null;
        } catch (_) {}
      }
      if (savedKeyCtx) {
        savedKeyCtx.key.fill(0);
        savedKeyCtx.salt.fill(0);
      }
      return { success: false, error: err.message };
    }
  });

  // Sync audit history for active vault
  ipcMain.handle('vault:syncHistory', async () => {
    try {
      const state = usbVaultService.getVaultState();
      if (!state.vaultDir) return { success: true, history: [] };
      return { success: true, history: vaultSyncService.getSyncHistory(state.vaultDir) };
    } catch (err) {
      return { success: false, error: err.message, history: [] };
    }
  });

  // Manual Instant Lock (Panic Button / Hotkey)
  ipcMain.handle('vault:lock', async (event, { reason } = {}) => {
    try {
      await usbVaultService.unmountVault({ emergency: false, reason: reason || 'Manual user lock triggered' });
      return { success: true, status: 'LOCKED' };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Get In-Memory Logs for diagnostics
  ipcMain.handle('vault:logs', async () => {
    return logger.getRecentLogs(200);
  });
}

module.exports = { registerVaultIpc };
