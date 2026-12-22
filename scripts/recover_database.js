/**
 * Jwellers Edith - Database Integrity & Recovery Helper
 *
 * Safely inspects active DB, rolling .bak backups, manifest-verified snapshots,
 * orphaned temporary files, and legacy ledger_snapshot.json exports.
 * Supports:
 *   --password=<pw>           Decrypt & run PRAGMA integrity_check on encrypted DB/.bak
 *   --import-snapshot=<path>  Safely import missing records from ledger_snapshot.json
 * Always archives/backs up the current DB before restoring or importing.
 */
const fs = require('fs');
const path = require('path');
const initSqlJs = require('sql.js');
const BackupManager = require('../database/backup_manager');
const {
  isValidSqliteHeader,
  atomicWriteBufferSync,
  cleanupOrphanedTempFiles,
  sha256File
} = require('../utils/safe_fs');
const {
  isEncryptedFile,
  isValidVaultPayloadFile,
  readEncryptionSalt,
  createKeyContext,
  encryptBuffer,
  decryptBuffer,
  wipeKey
} = require('../security/vault_crypto');

async function inspectDb(filePath, password = null) {
  if (!fs.existsSync(filePath)) return null;
  const size = fs.statSync(filePath).size;
  const encrypted = isEncryptedFile(filePath);

  if (encrypted && !password) {
    return {
      path: filePath,
      size,
      sha256: sha256File(filePath),
      encrypted: true,
      headerValid: true,
      integrityCheck: 'encrypted_locked (pass --password=<pw> to inspect)',
      customers: 0,
      bills: 0,
      girviLoans: 0,
      khata: 0
    };
  }

  let buffer = fs.readFileSync(filePath);
  if (encrypted) {
    try {
      buffer = decryptBuffer(buffer, password);
    } catch (err) {
      return {
        path: filePath,
        size,
        encrypted: true,
        headerValid: false,
        integrityCheck: 'decrypt_failed: ' + err.message,
        customers: 0,
        bills: 0,
        girviLoans: 0,
        khata: 0
      };
    }
  } else if (!isValidSqliteHeader(filePath)) {
    return { path: filePath, size, encrypted: false, headerValid: false, integrityCheck: 'invalid_header', customers: 0, bills: 0, girviLoans: 0, khata: 0 };
  }

  const SQL = await initSqlJs();
  const db = new SQL.Database(buffer);

  const getCount = (table) => {
    try {
      const res = db.exec(`SELECT count(*) as count FROM ${table}`);
      if (res && res[0] && res[0].values && res[0].values[0]) {
        return Number(res[0].values[0][0]) || 0;
      }
    } catch (_) {}
    return 0;
  };

  let integrityCheck = 'unknown';
  try {
    const res = db.exec('PRAGMA integrity_check');
    integrityCheck = res && res[0] && res[0].values && res[0].values[0] ? String(res[0].values[0][0]) : 'unknown';
  } catch (e) {
    integrityCheck = 'error: ' + e.message;
  }

  const info = {
    path: filePath,
    size,
    sha256: sha256File(filePath),
    encrypted,
    headerValid: true,
    integrityCheck,
    customers: getCount('customers'),
    bills: getCount('bills'),
    girviLoans: getCount('girvi_loans'),
    khata: getCount('khata_transactions')
  };
  db.close();
  return info;
}

function inspectLedgerSnapshot(searchRoots) {
  const candidates = [];
  for (const root of searchRoots) {
    const p = path.join(root, 'JwellersEdith_Sync', 'ledger_snapshot.json');
    if (fs.existsSync(p)) {
      try {
        const data = JSON.parse(fs.readFileSync(p, 'utf8'));
        candidates.push({
          path: p,
          customers: Array.isArray(data.customers) ? data.customers.length : 0,
          bills: Array.isArray(data.bills) ? data.bills.length : 0,
          girviLoans: Array.isArray(data.girvi_loans) ? data.girvi_loans.length : 0,
          updatedAt: data.updatedAt || data.timestamp || null
        });
      } catch (err) {
        candidates.push({ path: p, error: err.message });
      }
    }
  }
  return candidates;
}

/**
 * Safely imports missing customers, bills, and girvi_loans from ledger_snapshot.json into dbPath.
 * Creates a verified safety backup first, skips existing IDs (idempotent), and verifies integrity.
 */
async function importLedgerSnapshot(dbPath, snapshotPath, password = null) {
  if (!fs.existsSync(dbPath)) throw new Error(`Database not found: ${dbPath}`);
  if (!fs.existsSync(snapshotPath)) throw new Error(`Snapshot file not found: ${snapshotPath}`);

  const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
  const vaultDir = path.dirname(dbPath);
  const safetyBackup = BackupManager.createFileSafetyBackup(dbPath, path.join(vaultDir, 'backups'), 'pre_snapshot_import');

  const rawBuf = fs.readFileSync(dbPath);
  const encrypted = isEncryptedFile(dbPath);
  let keyCtx = null;
  let plainBuf = rawBuf;

  if (encrypted) {
    if (!password) throw new Error('Password is required to import snapshot into an encrypted database.');
    keyCtx = createKeyContext(password, readEncryptionSalt(rawBuf));
    plainBuf = decryptBuffer(rawBuf, keyCtx);
  }

  const SQL = await initSqlJs();
  const db = new SQL.Database(plainBuf);
  const imported = { customers: 0, bills: 0, girviLoans: 0 };

  const getCols = (table) => {
    const out = [];
    const st = db.prepare(`PRAGMA table_info(${table})`);
    while (st.step()) out.push(st.getAsObject().name);
    st.free();
    return out;
  };
  const getOne = (sql, params = []) => {
    const st = db.prepare(sql);
    if (params.length) st.bind(params);
    const r = st.step() ? st.getAsObject() : null;
    st.free();
    return r;
  };
  const insertGeneric = (table, row, cols) => {
    const useCols = cols.filter(c => c !== 'id' && Object.prototype.hasOwnProperty.call(row, c));
    const st = db.prepare(`INSERT INTO ${table} (${useCols.join(', ')}) VALUES (${useCols.map(() => '?').join(', ')})`);
    st.bind(useCols.map(c => (row[c] === undefined ? null : row[c])));
    st.step();
    st.free();
  };

  try {
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('BEGIN IMMEDIATE TRANSACTION');

    const custCols = getCols('customers');
    const custIdMap = new Map();
    for (const c of (Array.isArray(snapshot.customers) ? snapshot.customers : [])) {
      if (!c.customer_id) continue;
      const existing = getOne('SELECT id FROM customers WHERE customer_id = ?', [c.customer_id]);
      if (existing) {
        custIdMap.set(c.customer_id, existing.id);
      } else {
        insertGeneric('customers', c, custCols);
        const row = getOne('SELECT id FROM customers WHERE customer_id = ?', [c.customer_id]);
        if (row) custIdMap.set(c.customer_id, row.id);
        imported.customers++;
      }
    }

    const defaultUser = getOne('SELECT id FROM users ORDER BY id ASC LIMIT 1');
    const billCols = getCols('bills');
    for (const b of (Array.isArray(snapshot.bills) ? snapshot.bills : [])) {
      if (!b.invoice_number || !defaultUser) continue;
      if (getOne('SELECT id FROM bills WHERE invoice_number = ?', [b.invoice_number])) continue;
      const mappedCust = custIdMap.get(b.customer_code || b.customer_id_code) || (b.customer_id ? getOne('SELECT id FROM customers WHERE id = ?', [b.customer_id])?.id : null);
      if (!mappedCust) continue;
      insertGeneric('bills', { ...b, customer_id: mappedCust, user_id: defaultUser.id }, billCols);
      imported.bills++;
    }

    const girviCols = getCols('girvi_loans');
    for (const g of (Array.isArray(snapshot.girvi_loans) ? snapshot.girvi_loans : [])) {
      if (!g.uuid && !g.loan_number) continue;
      const dup = g.uuid
        ? getOne('SELECT id FROM girvi_loans WHERE uuid = ?', [g.uuid])
        : getOne('SELECT id FROM girvi_loans WHERE loan_number = ?', [g.loan_number]);
      if (dup) continue;
      const mappedCust = g.customer_code ? (custIdMap.get(g.customer_code) || null) : null;
      insertGeneric('girvi_loans', { ...g, customer_id: mappedCust }, girviCols);
      imported.girviLoans++;
    }

    db.exec('COMMIT');

    const ic = db.exec('PRAGMA integrity_check')[0]?.values?.[0]?.[0];
    if (ic !== 'ok') throw new Error(`Post-import integrity check failed: ${ic}`);

    const outPlain = Buffer.from(db.export());
    const outFinal = encrypted ? encryptBuffer(outPlain, keyCtx) : outPlain;
    atomicWriteBufferSync(dbPath, outFinal, {
      backupPath: `${dbPath}.bak`,
      verifyFile: isValidVaultPayloadFile,
      shouldBackup: isValidVaultPayloadFile
    });

    return {
      success: true,
      imported,
      safetyBackupPath: safetyBackup ? safetyBackup.path : null
    };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    throw err;
  } finally {
    db.close();
    wipeKey(keyCtx);
  }
}

async function runRecovery(customDbPath = null, options = {}) {
  const password = options.password || process.env.JE_VAULT_PASSWORD || null;
  console.log('========================================================');
  console.log('  JWELLERS EDITH — DATABASE INTEGRITY & RECOVERY HELPER');
  console.log('========================================================\n');

  const drives = 'DEFGHIJKLMNOPQRSTUVWXYZ'.split('').map(d => `${d}:\\.jwellers_vault\\jwellers_edith.db`);
  if (customDbPath) drives.unshift(customDbPath);
  drives.push(path.join(__dirname, '../database/jewellery.db'));
  drives.push(path.join(process.env.APPDATA || '', 'jwellers-edith/data/jwellers_edith.db'));

  let activeDb = null;
  for (const candidate of drives) {
    if (candidate && fs.existsSync(candidate)) {
      activeDb = candidate;
      break;
    }
  }

  if (!activeDb) {
    console.log('No active database file detected on removable drives or default paths.');
    return { found: false };
  }

  if (options.importSnapshotPath) {
    const res = await importLedgerSnapshot(activeDb, options.importSnapshotPath, password);
    console.log(`Snapshot imported safely: +${res.imported.customers} customers, +${res.imported.bills} bills, +${res.imported.girviLoans} girvi.`);
    return { found: true, snapshotImported: true, ...res };
  }

  const vaultDir = path.dirname(activeDb);
  const cleanup = cleanupOrphanedTempFiles(vaultDir, { remove: false });
  if (cleanup.found.length > 0) {
    console.log(`Found ${cleanup.found.length} interrupted temporary file(s):`);
    cleanup.found.forEach(f => console.log(`  - ${f}`));
    console.log('');
  }

  console.log(`Active Database: ${activeDb}`);
  const activeInfo = await inspectDb(activeDb, password);
  console.log(`  - Size:      ${(activeInfo.size / 1024).toFixed(1)} KB`);
  console.log(`  - Encrypted: ${activeInfo.encrypted ? 'Yes (AES-256-GCM)' : 'No'}`);
  console.log(`  - Integrity: ${activeInfo.integrityCheck}`);
  console.log(`  - Customers: ${activeInfo.customers}`);
  console.log(`  - Bills:     ${activeInfo.bills}`);
  console.log(`  - Girvi:     ${activeInfo.girviLoans}\n`);

  const bakFile = `${activeDb}.bak`;
  if (fs.existsSync(bakFile)) {
    console.log(`Found Rolling Backup (.bak): ${bakFile}`);
    const bakInfo = await inspectDb(bakFile, password);
    console.log(`  - Size:      ${(bakInfo.size / 1024).toFixed(1)} KB`);
    console.log(`  - Integrity: ${bakInfo.integrityCheck}`);
    console.log(`  - Customers: ${bakInfo.customers}`);
    console.log(`  - Bills:     ${bakInfo.bills}`);
    console.log(`  - Girvi:     ${bakInfo.girviLoans}\n`);

    const activeCorrupt = !activeInfo.headerValid || (activeInfo.integrityCheck !== 'ok' && !activeInfo.integrityCheck.startsWith('encrypted_locked'));
    const bakValid = bakInfo.headerValid && bakInfo.integrityCheck === 'ok';
    const bakHasMore = bakInfo.customers > activeInfo.customers || bakInfo.bills > activeInfo.bills || bakInfo.girviLoans > activeInfo.girviLoans;

    if (bakValid && (activeCorrupt || bakHasMore)) {
      console.log(activeCorrupt
        ? 'ALERT: Active database is corrupted; restoring valid .bak copy!'
        : 'ALERT: The .bak file contains MORE records than the current database!'
      );
      const archivePath = `${activeDb}.corrupted_${Date.now()}`;
      fs.copyFileSync(activeDb, archivePath);
      atomicWriteBufferSync(activeDb, fs.readFileSync(bakFile), { verifyFile: isValidVaultPayloadFile });
      console.log(`  Archived old DB to: ${archivePath}`);
      console.log('  Restored database from verified .bak copy.');
      return { found: true, restored: true, from: bakFile, archived: archivePath };
    }
  }

  const bm = new BackupManager();
  const latest = bm.findLatestValidBackup(vaultDir);
  if (latest) {
    console.log(`Latest verified snapshot: ${latest.path} (${latest.createdAt})`);
  }

  const snapshotRoots = 'DEFGHIJKLMNOPQRSTUVWXYZ'.split('').map(d => `${d}:\\`);
  snapshotRoots.push(path.dirname(vaultDir));
  const snapshots = inspectLedgerSnapshot(snapshotRoots);
  if (snapshots.length > 0) {
    console.log('\nFound JwellersEdith_Sync/ledger_snapshot.json fallback file(s):');
    snapshots.forEach(s => {
      if (s.error) console.log(`  - ${s.path} (unreadable: ${s.error})`);
      else console.log(`  - ${s.path} (customers: ${s.customers}, bills: ${s.bills}, girvi: ${s.girviLoans})`);
    });
  }

  console.log('\nIntegrity check complete.');
  return { found: true, restored: false, activeInfo, latestSnapshot: latest, ledgerSnapshots: snapshots };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  let customPath = null;
  let password = null;
  let importSnapshotPath = null;
  for (const a of args) {
    if (a.startsWith('--password=')) password = a.slice('--password='.length);
    else if (a.startsWith('--import-snapshot=')) importSnapshotPath = a.slice('--import-snapshot='.length);
    else if (!customPath) customPath = a;
  }
  runRecovery(customPath, { password, importSnapshotPath }).catch(err => console.error('Recovery error:', err));
}

module.exports = { inspectDb, inspectLedgerSnapshot, importLedgerSnapshot, runRecovery };
