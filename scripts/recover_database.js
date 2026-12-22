/**
 * Jwellers Edith - Database Integrity & Recovery Helper
 *
 * Safely inspects active DB, rolling .bak backups, manifest-verified snapshots,
 * orphaned temporary files, and legacy ledger_snapshot.json exports.
 * Always archives the current DB before restoring.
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

async function inspectDb(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const headerValid = isValidSqliteHeader(filePath);
  const size = fs.statSync(filePath).size;
  if (!headerValid) {
    return { path: filePath, size, headerValid: false, integrityCheck: 'invalid_header', customers: 0, bills: 0, girviLoans: 0, khata: 0 };
  }

  const SQL = await initSqlJs();
  const buffer = fs.readFileSync(filePath);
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

async function runRecovery(customDbPath = null) {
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

  const vaultDir = path.dirname(activeDb);
  const cleanup = cleanupOrphanedTempFiles(vaultDir, { remove: false });
  if (cleanup.found.length > 0) {
    console.log(`Found ${cleanup.found.length} interrupted temporary file(s):`);
    cleanup.found.forEach(f => console.log(`  - ${f}`));
    console.log('');
  }

  console.log(`Active Database: ${activeDb}`);
  const activeInfo = await inspectDb(activeDb);
  console.log(`  - Size:      ${(activeInfo.size / 1024).toFixed(1)} KB`);
  console.log(`  - Integrity: ${activeInfo.integrityCheck}`);
  console.log(`  - Customers: ${activeInfo.customers}`);
  console.log(`  - Bills:     ${activeInfo.bills}`);
  console.log(`  - Girvi:     ${activeInfo.girviLoans}\n`);

  const bakFile = `${activeDb}.bak`;
  if (fs.existsSync(bakFile)) {
    console.log(`Found Rolling Backup (.bak): ${bakFile}`);
    const bakInfo = await inspectDb(bakFile);
    console.log(`  - Size:      ${(bakInfo.size / 1024).toFixed(1)} KB`);
    console.log(`  - Integrity: ${bakInfo.integrityCheck}`);
    console.log(`  - Customers: ${bakInfo.customers}`);
    console.log(`  - Bills:     ${bakInfo.bills}`);
    console.log(`  - Girvi:     ${bakInfo.girviLoans}\n`);

    const activeCorrupt = !activeInfo.headerValid || activeInfo.integrityCheck !== 'ok';
    const bakValid = bakInfo.headerValid && bakInfo.integrityCheck === 'ok';
    const bakHasMore = bakInfo.customers > activeInfo.customers || bakInfo.bills > activeInfo.bills || bakInfo.girviLoans > activeInfo.girviLoans;

    if (bakValid && (activeCorrupt || bakHasMore)) {
      console.log(activeCorrupt
        ? 'ALERT: Active database is corrupted; restoring valid .bak copy!'
        : 'ALERT: The .bak file contains MORE records than the current database!'
      );
      const archivePath = `${activeDb}.corrupted_${Date.now()}`;
      fs.copyFileSync(activeDb, archivePath);
      atomicWriteBufferSync(activeDb, fs.readFileSync(bakFile), { verifyFile: isValidSqliteHeader });
      console.log(`  Archived old DB to: ${archivePath}`);
      console.log('  Restored database from verified .bak copy.');
      return { found: true, restored: true, from: bakFile, archived: archivePath };
    }
  }

  // Check manifest-verified historical backups
  const bm = new BackupManager();
  const latest = bm.findLatestValidBackup(vaultDir);
  if (latest) {
    console.log(`Latest verified snapshot: ${latest.path} (${latest.createdAt})`);
  }

  // Check ledger_snapshot.json fallback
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
  runRecovery(process.argv[2] || null).catch(err => console.error('Recovery error:', err));
}

module.exports = { inspectDb, inspectLedgerSnapshot, runRecovery };
