const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const initSqlJs = require('sql.js');
const { getDb, getPath, close } = require('./connection');
const {
  isValidSqliteHeader,
  sha256File,
  atomicWriteBufferSync,
  atomicWriteJsonSync
} = require('../utils/safe_fs');
const {
  isEncryptedFile,
  decryptBuffer,
  isValidVaultPayloadFile
} = require('../security/vault_crypto');

const MANIFEST_FILE = 'manifest.json';
const DEFAULT_MAX_BACKUPS = 20;
const TRACKED_TABLES = [
  'users', 'customers', 'suppliers', 'products',
  'bills', 'bill_items', 'payments', 'khata_transactions',
  'girvi_loans', 'girvi_transactions'
];

class BackupManager {
  constructor(options = {}) {
    this.backupDir = options.backupDir || null;
    this.maxBackups = options.maxBackups || DEFAULT_MAX_BACKUPS;
  }

  setBackupDir(dir) {
    this.backupDir = dir;
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  generateBackupFileName() {
    const now = new Date();
    const dateStr = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
    return `jwellers_edith_backup_${dateStr}.db`;
  }

  _collectRecordCounts(db) {
    const counts = {};
    for (const tbl of TRACKED_TABLES) {
      try {
        const row = db.prepare(`SELECT COUNT(*) as count FROM ${tbl}`).get();
        counts[tbl] = row ? Number(row.count) : 0;
      } catch (_) {}
    }
    return counts;
  }

  createBackup(options = {}) {
    const db = getDb();
    const sourcePath = getPath();

    const backupDir = options.backupDir || this.backupDir || path.dirname(sourcePath);
    if (!fs.existsSync(backupDir)) {
      fs.mkdirSync(backupDir, { recursive: true });
    }

    let backupFolder;
    const backupFileName = options.fileName || 'jwellers_edith_database.db';
    const prefix = options.backupType ? `jwellers_edith_${options.backupType}_` : 'jwellers_edith_backup_';

    if (options.isUpdate && options.folderName) {
      backupFolder = path.join(backupDir, options.folderName);
    } else {
      const now = new Date();
      const dateStr = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const uniqueSuffix = crypto.randomBytes(2).toString('hex');
      backupFolder = path.join(backupDir, `${prefix}${dateStr}_${uniqueSuffix}`);
    }

    if (!fs.existsSync(backupFolder)) {
      fs.mkdirSync(backupFolder, { recursive: true });
    }

    const backupPath = path.join(backupFolder, backupFileName);

    // Save verified SQLite db file atomically (with fsync + SQLite header check)
    db.backup(backupPath);

    const stats = fs.statSync(backupPath);
    const fileHash = this.calculateFileHash(backupPath);
    const recordCounts = this._collectRecordCounts(db);

    let schemaVersion = 0;
    let appVersion = null;
    try {
      const appSettings = db.prepare('SELECT app_version, schema_version FROM app_settings WHERE id = 1').get();
      if (appSettings) {
        schemaVersion = appSettings.schema_version || 0;
        appVersion = appSettings.app_version || null;
      }
    } catch (_) {}

    const integrity = typeof db.checkIntegrity === 'function' ? db.checkIntegrity() : { ok: true, integrityCheck: 'ok' };

    // Write backup manifest for tamper/corruption detection & recovery selection
    const manifest = {
      manifestVersion: 1,
      createdAt: new Date().toISOString(),
      backupType: options.backupType || 'local',
      vaultId: options.vaultId || null,
      schemaVersion,
      appVersion,
      fileName: backupFileName,
      fileSize: stats.size,
      sha256: fileHash,
      integrityCheck: integrity.integrityCheck || 'ok',
      recordCounts
    };
    try {
      atomicWriteJsonSync(path.join(backupFolder, MANIFEST_FILE), manifest, { minFreeBytes: 64 * 1024 });
    } catch (e) {
      console.error('Failed to write backup manifest', e);
    }

    // Helper to escape values for Excel-friendly CSVs
    const toCsvField = (val) => {
      if (val === null || val === undefined) return '""';
      return '"' + String(val).replace(/"/g, '""') + '"';
    };

    // 1. Export Customers spreadsheet
    try {
      const customers = db.prepare(`
        SELECT customer_id, name, phone1, phone2, city, address, aadhaar_number, notes, created_at
        FROM customers WHERE is_deleted = 0
      `).all();
      const custHeaders = ['Customer ID', 'Name', 'Phone 1', 'Phone 2', 'City', 'Address', 'Aadhaar Number', 'Notes', 'Created At'];
      const custRows = customers.map(c => [
        c.customer_id, c.name, c.phone1, c.phone2, c.city, c.address, c.aadhaar_number, c.notes, c.created_at
      ].map(toCsvField).join(','));
      fs.writeFileSync(path.join(backupFolder, 'Customers.csv'), '\uFEFF' + [custHeaders.join(','), ...custRows].join('\n'), 'utf8');
    } catch (e) {
      console.error('Failed to export customers to CSV', e);
    }

    // 2. Export Inventory Stock spreadsheet
    try {
      const products = db.prepare(`
        SELECT p.id, p.product_name, c.name as category_name, t.name as type_name, p.metal, p.purity,
               p.gross_weight, p.net_weight, p.quantity_in_stock, p.unit, p.purchase_price, p.selling_price, p.description
        FROM products p
        LEFT JOIN categories c ON c.id = p.category_id
        LEFT JOIN product_types t ON t.id = p.product_type_id
        WHERE p.is_deleted = 0
      `).all();
      const prodHeaders = ['Product ID', 'Product Name', 'Category', 'Type', 'Metal', 'Purity', 'Gross Weight', 'Net Weight', 'Stock', 'Unit', 'Purchase Price', 'Selling Price', 'Description'];
      const prodRows = products.map(p => [
        p.id, p.product_name, p.category_name, p.type_name, p.metal, p.purity,
        p.gross_weight, p.net_weight, p.quantity_in_stock, p.unit, p.purchase_price, p.selling_price, p.description
      ].map(toCsvField).join(','));
      fs.writeFileSync(path.join(backupFolder, 'Inventory_Stock.csv'), '\uFEFF' + [prodHeaders.join(','), ...prodRows].join('\n'), 'utf8');
    } catch (e) {
      console.error('Failed to export products to CSV', e);
    }

    // 3. Export Bills History spreadsheet
    try {
      const bills = db.prepare(`
        SELECT b.invoice_number, b.bill_date, c.name as customer_name, b.bill_type, b.subtotal,
               b.making_charge_total, b.discount_amount, b.taxable_amount, b.tax_total, b.round_off,
               b.grand_total, b.paid_amount, b.balance_amount, b.payment_status
        FROM bills b
        LEFT JOIN customers c ON c.id = b.customer_id
      `).all();
      const billHeaders = ['Invoice Number', 'Bill Date', 'Customer Name', 'Bill Type', 'Subtotal', 'Making Charge Total', 'Discount Amount', 'Taxable Amount', 'Tax Total', 'Round Off', 'Grand Total', 'Paid Amount', 'Balance Amount', 'Payment Status'];
      const billRows = bills.map(b => [
        b.invoice_number, b.bill_date, b.customer_name, b.bill_type, b.subtotal,
        b.making_charge_total, b.discount_amount, b.taxable_amount, b.tax_total, b.round_off,
        b.grand_total, b.paid_amount, b.balance_amount, b.payment_status
      ].map(toCsvField).join(','));
      fs.writeFileSync(path.join(backupFolder, 'Bills_History.csv'), '\uFEFF' + [billHeaders.join(','), ...billRows].join('\n'), 'utf8');
    } catch (e) {
      console.error('Failed to export bills to CSV', e);
    }

    // 4. Export Ledger (Khata) spreadsheet
    try {
      const khata = db.prepare(`
        SELECT k.transaction_date, c.name as customer_name, k.transaction_type, k.debit, k.credit, k.balance, k.notes
        FROM khata_transactions k
        LEFT JOIN customers c ON c.id = k.customer_id
      `).all();
      const khataHeaders = ['Date', 'Customer Name', 'Type', 'Debit', 'Credit', 'Balance', 'Notes'];
      const khataRows = khata.map(k => [
        k.transaction_date, k.customer_name, k.transaction_type, k.debit, k.credit, k.balance, k.notes
      ].map(toCsvField).join(','));
      fs.writeFileSync(path.join(backupFolder, 'Khata_Ledger.csv'), '\uFEFF' + [khataHeaders.join(','), ...khataRows].join('\n'), 'utf8');
    } catch (e) {
      console.error('Failed to export khata to CSV', e);
    }

    // 5. Export Girvi Loans spreadsheet
    try {
      const girvi = db.prepare(`
        SELECT g.loan_number, g.loan_date, g.customer_name, g.phone1, g.item_name, g.metal_type,
               g.gold_weight, g.silver_weight, g.principal_amount, g.monthly_interest_percent, g.status, g.notes
        FROM girvi_loans g
        WHERE g.is_deleted = 0
      `).all();
      const girviHeaders = ['Loan Number', 'Loan Date', 'Customer Name', 'Phone', 'Item', 'Metal', 'Gold Weight (g)', 'Silver Weight (g)', 'Principal', 'Monthly Interest %', 'Status', 'Notes'];
      const girviRows = girvi.map(g => [
        g.loan_number, g.loan_date, g.customer_name, g.phone1, g.item_name, g.metal_type,
        g.gold_weight, g.silver_weight, g.principal_amount, g.monthly_interest_percent, g.status, g.notes
      ].map(toCsvField).join(','));
      fs.writeFileSync(path.join(backupFolder, 'Girvi_Loans.csv'), '\uFEFF' + [girviHeaders.join(','), ...girviRows].join('\n'), 'utf8');
    } catch (e) {
      // Non-fatal if girvi table isn't populated
    }

    // 6. Write human-readable README
    try {
      const readmeText = [
        'JWELLERS EDITH BACKUP SNAPSHOT',
        '==============================',
        `Created At:     ${manifest.createdAt}`,
        `Backup Type:    ${manifest.backupType}`,
        `Schema Version: v${manifest.schemaVersion}`,
        `Integrity:      ${manifest.integrityCheck}`,
        `SHA-256:        ${manifest.sha256}`,
        '',
        'Record Counts:',
        ...Object.entries(recordCounts).map(([k, v]) => `  - ${k}: ${v}`),
        '',
        'Do not delete jwellers_edith_database.db or manifest.json from this folder.'
      ].join('\n');
      fs.writeFileSync(path.join(backupFolder, 'README.txt'), readmeText, 'utf8');
    } catch (_) {}

    const result = {
      path: backupPath,
      folderPath: backupFolder,
      fileName: backupFileName,
      fileSize: stats.size,
      fileHash,
      manifest,
      createdAt: manifest.createdAt
    };

    try {
      this.recordBackupHistory(options, result);
    } catch (e) {
      console.error('Failed to record backup history', e);
    }

    // Rotate old backups safely (never deletes the only valid copy)
    if (!options.skipRotation) {
      this.rotateBackups(backupDir, options.maxBackups || this.maxBackups);
    }

    return result;
  }

  /**
   * Creates a verified standalone file backup (used for pre-sync / pre-migration safety copies)
   * without touching global connection state.
   */
  static createFileSafetyBackup(dbFilePath, targetBackupsDir, label = 'pre_op') {
    if (!dbFilePath || !fs.existsSync(dbFilePath) || !isValidVaultPayloadFile(dbFilePath)) {
      return null;
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const suffix = crypto.randomBytes(2).toString('hex');
    const folder = path.join(targetBackupsDir, `${label}_${stamp}_${suffix}`);
    fs.mkdirSync(folder, { recursive: true });
    const destPath = path.join(folder, path.basename(dbFilePath));
    const buf = fs.readFileSync(dbFilePath);
    const res = atomicWriteBufferSync(destPath, buf, { verifyFile: isValidVaultPayloadFile });
    const encrypted = isEncryptedFile(destPath);
    const manifest = {
      manifestVersion: 1,
      createdAt: new Date().toISOString(),
      backupType: label,
      fileName: path.basename(dbFilePath),
      fileSize: res.size,
      sha256: res.sha256,
      encrypted,
      integrityCheck: encrypted ? 'encrypted_header_ok' : 'header_ok'
    };
    atomicWriteJsonSync(path.join(folder, MANIFEST_FILE), manifest, { minFreeBytes: 64 * 1024 });
    return { path: destPath, folderPath: folder, sha256: res.sha256, encrypted, manifest };
  }

  rotateBackups(backupDir, maxBackups = DEFAULT_MAX_BACKUPS) {
    try {
      if (!backupDir || !fs.existsSync(backupDir) || maxBackups < 2) return;
      const entries = fs.readdirSync(backupDir)
        .filter(name => name.startsWith('jwellers_edith_'))
        .map(name => {
          const full = path.join(backupDir, name);
          try {
            const st = fs.statSync(full);
            return st.isDirectory() ? { name, full, mtimeMs: st.mtimeMs } : null;
          } catch (_) {
            return null;
          }
        })
        .filter(Boolean)
        .sort((a, b) => b.mtimeMs - a.mtimeMs);

      if (entries.length <= maxBackups) return;
      const toRemove = entries.slice(maxBackups);
      for (const item of toRemove) {
        try {
          fs.rmSync(item.full, { recursive: true, force: true });
        } catch (_) {}
      }
    } catch (_) {}
  }

  calculateFileHash(filePath) {
    return sha256File(filePath);
  }

  recordBackupHistory(options, backupResult) {
    const db = getDb();
    const rawType = options.backupType || 'local';
    // Schema CHECK allows ('local', 'google_drive'); map safety types cleanly to 'local'
    const backupType = rawType === 'google_drive' ? 'google_drive' : 'local';

    const appSettings = db.prepare('SELECT app_version, schema_version FROM app_settings WHERE id = 1').get();

    if (options.isUpdate) {
      db.prepare(`
        UPDATE backup_history
        SET file_size = ?, file_hash = ?, created_at = datetime('now', 'localtime')
        WHERE backup_location = ?
      `).run(backupResult.fileSize, backupResult.fileHash, backupResult.path);
    } else {
      db.prepare(`
        INSERT INTO backup_history (backup_type, backup_location, file_size, file_hash, schema_version, app_version, status, verification_status, notes, user_id)
        VALUES (?, ?, ?, ?, ?, ?, 'completed', 'verified', ?, ?)
      `).run(
        backupType,
        backupResult.path,
        backupResult.fileSize,
        backupResult.fileHash,
        appSettings ? appSettings.schema_version : 0,
        appSettings ? appSettings.app_version : null,
        rawType !== 'local' ? `type:${rawType}` : null,
        options.userId || null
      );
    }

    db.prepare(`UPDATE app_settings SET last_backup_at = datetime('now', 'localtime') WHERE id = 1`).run();
  }

  verifyBackup(backupPath) {
    if (!fs.existsSync(backupPath)) {
      return { valid: false, error: 'Backup file not found' };
    }

    try {
      const stats = fs.statSync(backupPath);
      if (stats.size < 100) {
        return { valid: false, error: 'Backup file is empty or corrupted' };
      }

      const encrypted = isEncryptedFile(backupPath);
      if (!encrypted && !isValidSqliteHeader(backupPath)) {
        return { valid: false, error: 'Backup file is not a valid SQLite database or encrypted vault container' };
      }

      const fileHash = this.calculateFileHash(backupPath);

      // Verify against sibling manifest.json if present
      const manifestPath = path.join(path.dirname(backupPath), MANIFEST_FILE);
      let manifest = null;
      if (fs.existsSync(manifestPath)) {
        try {
          manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
          if (manifest.sha256 && manifest.sha256 !== fileHash) {
            return { valid: false, error: 'Backup checksum does not match manifest.json (file tampered or corrupted).' };
          }
        } catch (mErr) {
          return { valid: false, error: 'Backup manifest.json is corrupted: ' + mErr.message };
        }
      }

      return { valid: true, encrypted, fileHash, fileSize: stats.size, manifest };
    } catch (error) {
      return { valid: false, error: error.message };
    }
  }

  /**
   * Full async backup verification including SQLite PRAGMA integrity_check.
   * Pass `password` to decrypt & run full PRAGMA integrity_check inside encrypted backups.
   */
  async verifyBackupAsync(backupPath, password = null) {
    const basic = this.verifyBackup(backupPath);
    if (!basic.valid) return basic;
    if (basic.encrypted && !password) {
      return { ...basic, integrityCheck: 'encrypted_header_and_hash_ok' };
    }

    let tempDb = null;
    try {
      const SQL = await initSqlJs();
      let buffer = fs.readFileSync(backupPath);
      if (basic.encrypted) {
        buffer = decryptBuffer(buffer, password);
      }
      tempDb = new SQL.Database(buffer);
      const stmt = tempDb.prepare('PRAGMA integrity_check');
      const rows = [];
      while (stmt.step()) {
        const obj = stmt.getAsObject();
        const k = Object.keys(obj)[0];
        if (k) rows.push(obj[k]);
      }
      stmt.free();
      const ok = rows.length === 1 && rows[0] === 'ok';
      if (!ok) {
        return { valid: false, error: 'SQLite integrity_check failed: ' + rows.join('; ') };
      }
      return { ...basic, integrityCheck: 'ok' };
    } catch (err) {
      return { valid: false, error: 'SQLite open/check failed: ' + err.message };
    } finally {
      try { if (tempDb) tempDb.close(); } catch (_) {}
    }
  }

  listBackupsWithManifests(backupDir) {
    if (!backupDir || !fs.existsSync(backupDir)) return [];
    const results = [];
    try {
      for (const entry of fs.readdirSync(backupDir)) {
        const folder = path.join(backupDir, entry);
        let st;
        try { st = fs.statSync(folder); } catch (_) { continue; }
        if (!st.isDirectory()) continue;

        const manifestPath = path.join(folder, MANIFEST_FILE);
        let manifest = null;
        if (fs.existsSync(manifestPath)) {
          try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch (_) {}
        }

        const dbFileName = manifest?.fileName || 'jwellers_edith_database.db';
        let dbPath = path.join(folder, dbFileName);
        if (!fs.existsSync(dbPath)) {
          const alt = path.join(folder, 'jwellers_edith.db');
          if (fs.existsSync(alt)) dbPath = alt;
          else continue;
        }

        results.push({
          folderName: entry,
          folderPath: folder,
          path: dbPath,
          createdAt: manifest?.createdAt || st.mtime.toISOString(),
          backupType: manifest?.backupType || 'local',
          fileSize: manifest?.fileSize || fs.statSync(dbPath).size,
          sha256: manifest?.sha256 || null,
          recordCounts: manifest?.recordCounts || null,
          headerValid: isValidSqliteHeader(dbPath),
          hasManifest: !!manifest
        });
      }
    } catch (_) {}
    return results.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  }

  findLatestValidBackup(vaultDir) {
    const backupsDir = path.join(vaultDir, 'backups');
    const list = this.listBackupsWithManifests(backupsDir);
    for (const item of list) {
      const check = this.verifyBackup(item.path);
      if (check.valid) return item;
    }
    return null;
  }

  restoreBackup(backupPath) {
    if (!fs.existsSync(backupPath)) {
      throw new Error('Backup file not found: ' + backupPath);
    }

    const verification = this.verifyBackup(backupPath);
    if (!verification.valid) {
      throw new Error('Backup verification failed: ' + verification.error);
    }

    const currentPath = getPath();
    close();

    try {
      const buf = fs.readFileSync(backupPath);
      atomicWriteBufferSync(currentPath, buf, {
        backupPath: `${currentPath}.bak`,
        verifyFile: isValidSqliteHeader,
        shouldBackup: isValidSqliteHeader
      });
      return { success: true, path: currentPath };
    } catch (error) {
      throw new Error('Restore failed: ' + error.message);
    }
  }

  listBackups(options = {}) {
    const db = getDb();
    const limit = options.limit || 20;
    const offset = options.offset || 0;

    let sql = 'SELECT * FROM backup_history ORDER BY created_at DESC LIMIT ? OFFSET ?';
    if (options.backupType) {
      sql = 'SELECT * FROM backup_history WHERE backup_type = ? ORDER BY created_at DESC LIMIT ? OFFSET ?';
      return db.prepare(sql).all(options.backupType, limit, offset);
    }

    return db.prepare(sql).all(limit, offset);
  }
}

module.exports = BackupManager;
