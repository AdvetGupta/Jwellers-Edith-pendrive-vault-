const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const safeFs = require('../utils/safe_fs');
const { Database } = require('../database/sqlite_shim');
const connection = require('../database/connection');
const { initialize } = require('../database/init');
const BackupManager = require('../database/backup_manager');
const usbVaultService = require('../services/usb_vault.service');
const vaultSyncService = require('../services/vault_sync.service');
const { hashPassword } = require('../security/password');
const { runRecovery } = require('../scripts/recover_database');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function createSeededVault(rootDir, vaultId, shopName = 'Test Gold House', gstNumber = '27ABCDE1234F1Z5') {
  const vaultDir = path.join(rootDir, '.jwellers_vault');
  const backupsDir = path.join(vaultDir, 'backups');
  const logsDir = path.join(vaultDir, 'logs');
  fs.mkdirSync(backupsDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });

  const sigPath = path.join(vaultDir, '.vault_sig');
  const dbPath = path.join(vaultDir, 'jwellers_edith.db');
  const createdAt = new Date().toISOString();
  const sig = {
    magic: 'EDITH_VAULT_V1',
    vaultId,
    shopName,
    createdAt,
    signature: usbVaultService.generateSignature(vaultId, createdAt),
    version: '1.0'
  };
  safeFs.atomicWriteJsonSync(sigPath, sig, { minFreeBytes: 1024 });

  await connection.open(dbPath);
  await initialize(dbPath);
  const db = connection.getDb();

  // Seed owner + shop settings
  const ownerRole = db.prepare("SELECT id FROM roles WHERE name = 'owner'").get();
  db.prepare(
    'INSERT INTO users (username, password_hash, display_name, role_id, is_active) VALUES (?, ?, ?, ?, 1)'
  ).run('owner', hashPassword('owner123'), 'Owner', ownerRole.id);
  db.prepare(
    'UPDATE shop_settings SET shop_name = ?, gst_number = ? WHERE id = 1'
  ).run(shopName, gstNumber);
  db.flushSync({ strict: true });
  connection.close();

  return { rootDir, vaultDir, backupsDir, sigPath, dbPath, sig };
}

async function runTests() {
  console.log('========================================================');
  console.log('  STARTING PENDRIVE VAULT RELIABILITY TEST SUITE');
  console.log('========================================================\n');

  const base = makeTempDir('je_rel_');
  let passed = 0;

  try {
    // 1. Safe HMAC signature check (no RangeError on short/corrupt hex)
    assert.strictEqual(usbVaultService.verifySignature({ magic: 'EDITH_VAULT_V1', vaultId: 'v1', createdAt: '2026', signature: 'abc' }), false);
    assert.strictEqual(usbVaultService.verifySignature({ magic: 'EDITH_VAULT_V1', vaultId: 'v1', createdAt: '2026', signature: 'z'.repeat(64) }), false);
    assert.strictEqual(usbVaultService.verifySignature(null), false);
    console.log('PASS 1: Malformed/short/non-hex signatures safely rejected.');
    passed++;

    // 2. Atomic write + insufficient space ENOSPC protection + orphan cleanup
    const atomDir = path.join(base, 'atom');
    fs.mkdirSync(atomDir, { recursive: true });
    safeFs.ensureWritableDir(atomDir);
    const atomFile = path.join(atomDir, 'sample.bin');
    const r1 = safeFs.atomicWriteBufferSync(atomFile, Buffer.from('hello world'), { minFreeBytes: 1024 });
    assert.strictEqual(r1.sha256, safeFs.sha256File(atomFile));

    let enospcThrown = false;
    try {
      safeFs.atomicWriteBufferSync(atomFile, Buffer.from('too big'), { minFreeBytes: 1e18 });
    } catch (e) {
      enospcThrown = e.code === 'ENOSPC';
    }
    assert.strictEqual(enospcThrown, true, 'Insufficient space must fail with ENOSPC');
    assert.strictEqual(fs.readFileSync(atomFile, 'utf8'), 'hello world', 'Original file must remain untouched on failed write');

    const orphan1 = path.join(atomDir, 'jwellers_edith.db.tmp_12345');
    const orphan2 = path.join(atomDir, 'jwellers_edith.db.tmp_99_12345_abcd1234');
    fs.writeFileSync(orphan1, 'partial');
    fs.writeFileSync(orphan2, 'partial');
    const cleaned = safeFs.cleanupOrphanedTempFiles(atomDir, { remove: true });
    assert.strictEqual(cleaned.removed.length, 2, 'Orphaned temp files must be cleaned');
    console.log('PASS 2: Atomic write, ENOSPC protection, write probe, and orphan cleanup verified.');
    passed++;

    // 3. Corrupted DB guard + valid .bak preservation + recovery
    const vRec = await createSeededVault(path.join(base, 'rec_vault'), 'vault_rec_1');
    await connection.open(vRec.dbPath);
    const dbRec = connection.getDb();
    dbRec.prepare("INSERT INTO customers (customer_id, name, phone1) VALUES ('CUST-0001', 'Asha Devi', '9999999999')").run();
    dbRec.flushSync({ strict: true });
    // Trigger one more write so .bak definitely contains valid data
    dbRec.prepare("INSERT INTO customers (customer_id, name, phone1) VALUES ('CUST-0002', 'Ravi Kumar', '8888888888')").run();
    dbRec.flushSync({ strict: true });
    connection.close();

    assert.ok(safeFs.isValidSqliteHeader(`${vRec.dbPath}.bak`), 'Valid .bak must exist');

    // Corrupt primary DB file
    fs.writeFileSync(vRec.dbPath, 'CORRUPTED_GARBAGE_BYTES'.repeat(20));
    let corruptCaught = false;
    let hasBakFlag = false;
    const badDb = new Database(vRec.dbPath);
    try {
      await badDb.init();
    } catch (e) {
      corruptCaught = e.code === 'DB_CORRUPTED';
      hasBakFlag = e.hasBackup === true;
    }
    assert.strictEqual(corruptCaught, true, 'Corrupted DB must throw DB_CORRUPTED');
    assert.strictEqual(hasBakFlag, true, 'Error must report valid .bak recovery copy');

    // Verify recovery helper archives corrupt file and restores valid DB
    const recRes = await runRecovery(vRec.dbPath);
    assert.strictEqual(recRes.restored, true, 'Recovery must restore valid DB from .bak');
    assert.ok(fs.existsSync(recRes.archived), 'Corrupted DB must be archived, not deleted');
    assert.strictEqual(safeFs.isValidSqliteHeader(vRec.dbPath), true, 'Restored DB must have valid SQLite header');
    console.log('PASS 3: Corruption detection, .bak preservation, and safe archive+restore verified.');
    passed++;

    // 4. Backup manifest + tamper detection + async PRAGMA integrity_check + rotation
    await connection.open(vRec.dbPath);
    const bm = new BackupManager({ backupDir: vRec.backupsDir, maxBackups: 2 });
    const b1 = bm.createBackup({ backupType: 'local', vaultId: 'vault_rec_1' });
    assert.ok(fs.existsSync(path.join(b1.folderPath, 'manifest.json')), 'Backup manifest.json must exist');
    assert.strictEqual(b1.manifest.sha256, b1.fileHash);
    const vAsync = await bm.verifyBackupAsync(b1.path);
    assert.strictEqual(vAsync.valid, true, 'Async verifyBackup must pass');
    assert.strictEqual(vAsync.integrityCheck, 'ok');

    // Tamper test on a copy
    const tamperedDir = path.join(base, 'tampered_bak');
    fs.cpSync(b1.folderPath, tamperedDir, { recursive: true });
    const tamperedDb = path.join(tamperedDir, b1.fileName);
    const tBuf = fs.readFileSync(tamperedDb);
    tBuf[tBuf.length - 1] = tBuf[tBuf.length - 1] ^ 0xff;
    fs.writeFileSync(tamperedDb, tBuf);
    const tamperedCheck = bm.verifyBackup(tamperedDb);
    assert.strictEqual(tamperedCheck.valid, false, 'Tampered backup must fail manifest SHA-256 check');

    // Rotation test (keep max 2)
    bm.createBackup({ backupType: 'local', vaultId: 'vault_rec_1' });
    await new Promise(r => setTimeout(r, 30));
    bm.createBackup({ backupType: 'local', vaultId: 'vault_rec_1' });
    const remaining = bm.listBackupsWithManifests(vRec.backupsDir);
    assert.strictEqual(remaining.length, 2, 'Rotation should keep at most maxBackups (2) versions');
    connection.close();
    console.log('PASS 4: Backup manifest, tamper detection, PRAGMA integrity_check, and rotation verified.');
    passed++;

    // 5. Anti-overwrite protection on initializeNewVault
    // (Simulated via direct check since C: is rejected and fake drive letters do not exist on Windows)
    await assert.rejects(() => usbVaultService.initializeNewVault('C:', 'Test'), /Refusing to create vault on C:/);
    await assert.rejects(() => usbVaultService.initializeNewVault('Q:', 'Test'), /not accessible|Invalid drive/i);
    console.log('PASS 5: initializeNewVault blocks C: drive and inaccessible drives.');
    passed++;

    // 6. Drive-letter relocation / preferred vaultId matching
    const vA = await createSeededVault(path.join(base, 'drive_a'), 'vault_shared_001');
    const vB = await createSeededVault(path.join(base, 'drive_b'), 'vault_other_999');
    const origRootsAsync = usbVaultService.getCandidateDriveRootsAsync.bind(usbVaultService);
    usbVaultService.getCandidateDriveRootsAsync = async () => [vB.rootDir, vA.rootDir];
    const foundMoved = await usbVaultService.scanForAuthorizedVaultAsync('vault_shared_001');
    assert.ok(foundMoved && foundMoved.sigData.vaultId === 'vault_shared_001', 'Must relocate vault by vaultId regardless of drive order');
    assert.strictEqual(foundMoved.driveRoot, vA.rootDir);
    usbVaultService.getCandidateDriveRootsAsync = origRootsAsync;
    console.log('PASS 6: Vault identification works by cryptographic vaultId across drive-letter changes.');
    passed++;

    // 7. Two-way sync across two PCs/vaults: merge, conflict, tombstone, FK remap, idempotency, pre-sync backups
    const pc1 = await createSeededVault(path.join(base, 'pc1_usb'), 'vault_sync_shared');
    const pc2 = await createSeededVault(path.join(base, 'pc2_usb'), 'vault_sync_shared');

    // Seed PC1 data
    await connection.open(pc1.dbPath);
    let d1 = connection.getDb();
    const u1 = d1.prepare('SELECT id FROM users LIMIT 1').get().id;
    d1.prepare("INSERT INTO customers (customer_id, name, phone1, city) VALUES ('CUST-0001', 'Shared Customer', '9000000001', 'Mumbai')").run();
    const c1Shared = d1.prepare("SELECT id FROM customers WHERE customer_id = 'CUST-0001'").get().id;
    d1.prepare("INSERT INTO customers (customer_id, name, phone1, city) VALUES ('CUST-0002', 'PC1 Only', '9000000002', 'Pune')").run();
    const c1Only = d1.prepare("SELECT id FROM customers WHERE customer_id = 'CUST-0002'").get().id;
    d1.prepare("INSERT INTO customers (customer_id, name, phone1, is_deleted, deleted_at) VALUES ('CUST-0004', 'Tombstone Case', '9000000004', 1, '2026-12-01')").run();
    d1.prepare("INSERT INTO bills (invoice_number, bill_type, customer_id, user_id, bill_date, grand_total, paid_amount, balance_amount, payment_status) VALUES ('INV-PC1-001', 'non_gst', ?, ?, '2026-12-01', 15000, 15000, 0, 'paid')").run(c1Only, u1);
    const b1Id = d1.prepare("SELECT id FROM bills WHERE invoice_number = 'INV-PC1-001'").get().id;
    d1.prepare("INSERT INTO bill_items (bill_id, item_type, description, net_weight, total) VALUES (?, 'manual', 'Gold Ring', 2.5, 15000)").run(b1Id);
    d1.prepare("INSERT INTO girvi_loans (uuid, loan_number, customer_id, customer_name, phone1, address, loan_date, item_name, metal_type, gold_weight, principal_amount, monthly_interest_percent) VALUES ('g-uuid-1', 'GIR-0001', ?, 'PC1 Only', '9000000002', 'Pune', '2026-12-01', 'Chain', 'gold', 10, 50000, 2)").run(c1Only);
    const g1Id = d1.prepare("SELECT id FROM girvi_loans WHERE uuid = 'g-uuid-1'").get().id;
    d1.prepare("INSERT INTO girvi_transactions (uuid, girvi_loan_id, transaction_date, transaction_type, amount, remaining_principal, user_id) VALUES ('gt-uuid-1', ?, '2026-12-01', 'loan_disbursement', 50000, 50000, ?)").run(g1Id, u1);
    d1.flushSync({ strict: true });
    connection.close();

    // Seed PC2 data (conflicting edit on CUST-0001, delete-vs-active on CUST-0004, unique CUST-0003 + bill + girvi)
    await connection.open(pc2.dbPath);
    let d2 = connection.getDb();
    const u2 = d2.prepare('SELECT id FROM users LIMIT 1').get().id;
    d2.prepare("INSERT INTO customers (customer_id, name, phone1, city) VALUES ('CUST-0001', 'Shared Customer', '9000000001', 'Delhi')").run();
    d2.prepare("INSERT INTO customers (customer_id, name, phone1, city) VALUES ('CUST-0003', 'PC2 Only', '9000000003', 'Jaipur')").run();
    const c2Only = d2.prepare("SELECT id FROM customers WHERE customer_id = 'CUST-0003'").get().id;
    d2.prepare("INSERT INTO customers (customer_id, name, phone1, is_deleted) VALUES ('CUST-0004', 'Tombstone Case', '9000000004', 0)").run();
    d2.prepare("INSERT INTO bills (invoice_number, bill_type, customer_id, user_id, bill_date, grand_total, paid_amount, balance_amount, payment_status) VALUES ('INV-PC2-001', 'gst', ?, ?, '2026-12-02', 22000, 22000, 0, 'paid')").run(c2Only, u2);
    d2.prepare("INSERT INTO girvi_loans (uuid, loan_number, customer_id, customer_name, phone1, address, loan_date, item_name, metal_type, gold_weight, principal_amount, monthly_interest_percent) VALUES ('g-uuid-2', 'GIR-0002', ?, 'PC2 Only', '9000000003', 'Jaipur', '2026-12-02', 'Bangle', 'gold', 15, 70000, 2)").run(c2Only);
    d2.flushSync({ strict: true });
    connection.close();

    // Preview sync
    const preview = await vaultSyncService.previewSync(pc1.dbPath, pc2.dbPath);
    assert.strictEqual(preview.compatible, true);
    assert.ok(preview.summary.additionsToLocal >= 3, 'Should detect PC2 additions for PC1');
    assert.ok(preview.summary.additionsToRemote >= 3, 'Should detect PC1 additions for PC2');
    assert.strictEqual(preview.summary.conflicts, 2, 'Should detect city conflict (CUST-0001) and delete conflict (CUST-0004)');
    assert.ok(preview.conflicts.some(c => c.key === 'cust-0004' && c.deleteConflict), 'Must flag tombstone delete conflict');

    // Execute sync with safe default 'skip' policy
    const syncRes = await vaultSyncService.executeSync(pc1.dbPath, pc2.dbPath, { conflictPolicy: 'skip' });
    assert.strictEqual(syncRes.success, true);
    assert.ok(fs.existsSync(syncRes.localPreBackup), 'Pre-sync backup of PC1 must exist');
    assert.ok(fs.existsSync(syncRes.remotePreBackup), 'Pre-sync backup of PC2 must exist');

    // Verify both sides have all unique records & zero duplicates
    await connection.open(pc1.dbPath);
    d1 = connection.getDb();
    assert.strictEqual(d1.prepare('SELECT COUNT(*) as c FROM customers').get().c, 4);
    assert.strictEqual(d1.prepare('SELECT COUNT(*) as c FROM bills').get().c, 2);
    assert.strictEqual(d1.prepare('SELECT COUNT(*) as c FROM girvi_loans').get().c, 2);
    assert.strictEqual(d1.prepare('SELECT COUNT(*) as c FROM girvi_transactions').get().c, 1);
    assert.strictEqual(d1.prepare("SELECT city FROM customers WHERE customer_id = 'CUST-0001'").get().city, 'Mumbai', 'Skipped conflict must preserve local value');
    assert.strictEqual(d1.checkIntegrity().ok, true);
    connection.close();

    await connection.open(pc2.dbPath);
    d2 = connection.getDb();
    assert.strictEqual(d2.prepare('SELECT COUNT(*) as c FROM customers').get().c, 4);
    assert.strictEqual(d2.prepare('SELECT COUNT(*) as c FROM bills').get().c, 2);
    assert.strictEqual(d2.prepare('SELECT COUNT(*) as c FROM bill_items').get().c, 1);
    assert.strictEqual(d2.prepare('SELECT COUNT(*) as c FROM girvi_loans').get().c, 2);
    assert.strictEqual(d2.prepare('SELECT COUNT(*) as c FROM girvi_transactions').get().c, 1);
    assert.strictEqual(d2.prepare("SELECT city FROM customers WHERE customer_id = 'CUST-0001'").get().city, 'Delhi', 'Skipped conflict must preserve remote value');
    assert.strictEqual(d2.checkIntegrity().ok, true);
    connection.close();

    // Idempotency test: second sync must add 0 records on both sides
    const syncAgain = await vaultSyncService.executeSync(pc1.dbPath, pc2.dbPath, { conflictPolicy: 'skip' });
    assert.strictEqual(syncAgain.stats.addedToLocal, 0, 'Repeat sync must add 0 records to local');
    assert.strictEqual(syncAgain.stats.addedToRemote, 0, 'Repeat sync must add 0 records to remote');

    // Sync history audit log
    const hist = vaultSyncService.getSyncHistory(pc1.vaultDir);
    assert.strictEqual(hist.length, 2, 'Sync history must record both sync runs');
    console.log('PASS 7: Two-way sync (merge, FK remap, conflict, tombstone, pre-sync backup, idempotency, history) verified.');
    passed++;

    // 8. Cross-vault / cross-account protection
    const otherVault = await createSeededVault(path.join(base, 'other_shop'), 'vault_different_shop', 'Other Shop', '29ZZZZZ9999Z1Z1');
    const crossPreview = await vaultSyncService.previewSync(pc1.dbPath, otherVault.dbPath);
    assert.strictEqual(crossPreview.compatible, false, 'Different vaultId/GST must be blocked by default');
    await assert.rejects(() => vaultSyncService.executeSync(pc1.dbPath, otherVault.dbPath), /Cross-vault|Cross-account/);
    console.log('PASS 8: Cross-vault / cross-account sync mixing prevented.');
    passed++;

    // 9. Large dataset test (500 customers + 500 bills merged cleanly)
    const big1 = await createSeededVault(path.join(base, 'big1'), 'vault_big');
    const big2 = await createSeededVault(path.join(base, 'big2'), 'vault_big');
    await connection.open(big1.dbPath);
    let bd = connection.getDb();
    const bu = bd.prepare('SELECT id FROM users LIMIT 1').get().id;
    bd.exec('BEGIN IMMEDIATE TRANSACTION');
    for (let i = 1; i <= 500; i++) {
      bd.prepare('INSERT INTO customers (customer_id, name, phone1) VALUES (?, ?, ?)').run(
        `CUST-${String(i).padStart(4, '0')}`,
        `Customer ${i}`,
        `98${String(i).padStart(8, '0')}`
      );
      const cid = bd.prepare('SELECT id FROM customers WHERE customer_id = ?').get(`CUST-${String(i).padStart(4, '0')}`).id;
      bd.prepare("INSERT INTO bills (invoice_number, bill_type, customer_id, user_id, bill_date, grand_total, paid_amount, balance_amount, payment_status) VALUES (?, 'non_gst', ?, ?, '2026-12-10', ?, ?, 0, 'paid')").run(
        `INV-B-${String(i).padStart(4, '0')}`, cid, bu, 1000 + i, 1000 + i
      );
    }
    bd.exec('COMMIT');
    connection.close();

    const bigSync = await vaultSyncService.executeSync(big1.dbPath, big2.dbPath);
    assert.strictEqual(bigSync.stats.addedToRemote, 1000, 'All 500 customers + 500 bills must sync to empty vault');
    await connection.open(big2.dbPath);
    assert.strictEqual(connection.getDb().prepare('SELECT COUNT(*) as c FROM customers').get().c, 500);
    assert.strictEqual(connection.getDb().prepare('SELECT COUNT(*) as c FROM bills').get().c, 500);
    assert.strictEqual(connection.getDb().checkIntegrity().ok, true);
    connection.close();
    console.log('PASS 9: Large dataset (500 customers + 500 bills) synced and integrity-verified.');
    passed++;

    console.log(`\n========================================================`);
    console.log(`  ALL ${passed}/9 RELIABILITY TEST GROUPS PASSED!`);
    console.log(`========================================================\n`);
  } finally {
    try { connection.close(); } catch (_) {}
    try { fs.rmSync(base, { recursive: true, force: true }); } catch (_) {}
  }
}

runTests().catch(err => {
  console.error('\nRELIABILITY TEST FAILED:', err);
  process.exit(1);
});
