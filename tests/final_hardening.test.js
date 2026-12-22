const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const connection = require('../database/connection');
const { initialize } = require('../database/init');
const BackupManager = require('../database/backup_manager');
const vaultCrypto = require('../security/vault_crypto');
const vaultSyncService = require('../services/vault_sync.service');
const authService = require('../services/auth.service');
const usbVaultService = require('../services/usb_vault.service');
const { hashPassword } = require('../security/password');
const { atomicWriteJsonSync } = require('../utils/safe_fs');
const { inspectDb, importLedgerSnapshot } = require('../scripts/recover_database');

function tmpDir(p) {
  return fs.mkdtempSync(path.join(os.tmpdir(), p));
}

async function seedEncryptedVault(rootDir, vaultId, password) {
  const vaultDir = path.join(rootDir, '.jwellers_vault');
  fs.mkdirSync(path.join(vaultDir, 'backups'), { recursive: true });
  fs.mkdirSync(path.join(vaultDir, 'logs'), { recursive: true });
  const sigPath = path.join(vaultDir, '.vault_sig');
  const dbPath = path.join(vaultDir, 'jwellers_edith.db');
  const createdAt = new Date().toISOString();
  const sig = {
    magic: 'EDITH_VAULT_V1',
    vaultId,
    shopName: 'Hardened Jewels',
    createdAt,
    encrypted: true,
    signature: usbVaultService.generateSignature(vaultId, createdAt),
    version: '1.0'
  };
  atomicWriteJsonSync(sigPath, sig, { minFreeBytes: 1024 });
  await connection.open(dbPath, { encryptionPassword: password });
  await initialize(dbPath);
  const db = connection.getDb();
  const role = db.prepare("SELECT id FROM roles WHERE name = 'owner'").get();
  db.prepare("INSERT INTO users (username, password_hash, display_name, role_id, is_active) VALUES ('owner', ?, 'Owner', ?, 1)")
    .run(hashPassword(password), role.id);
  db.flushSync({ strict: true });
  connection.close();
  return { rootDir, vaultDir, sigPath, dbPath, sig };
}

async function run() {
  console.log('========================================================');
  console.log('  FINAL HARDENING TEST SUITE');
  console.log('========================================================\n');

  const base = tmpDir('je_final_');
  try {
    // 1. app_settings.schema_version synced to 8
    const v1 = await seedEncryptedVault(path.join(base, 'enc1'), 'vault_enc_sync', 'PassOne!11');
    await connection.open(v1.dbPath, { encryptionPassword: 'PassOne!11' });
    const sv = connection.getDb().prepare('SELECT schema_version FROM app_settings WHERE id = 1').get().schema_version;
    assert.strictEqual(sv, 8, 'app_settings.schema_version must match highest applied migration (8)');
    console.log('PASS 1: app_settings.schema_version accurately reports v8.');

    // 2. Owner changePassword re-keys AES-256-GCM encryption
    const ownerRow = connection.getDb().prepare("SELECT id FROM users WHERE username = 'owner'").get();
    const chRes = authService.changePassword(ownerRow.id, 'PassOne!11', 'PassNew!22');
    assert.strictEqual(chRes.changed, true);
    assert.strictEqual(chRes.reEncrypted, true, 'Owner password change must re-key encrypted vault');
    connection.close();

    await assert.rejects(() => connection.open(v1.dbPath, { encryptionPassword: 'PassOne!11' }), /Incorrect storage password/);
    await connection.open(v1.dbPath, { encryptionPassword: 'PassNew!22' });
    assert.strictEqual(connection.getDb().checkIntegrity().ok, true);
    connection.close();
    console.log('PASS 2: Owner password change re-keys AES-256-GCM storage atomically.');

    // 3. Encrypted backup deep-check with password
    await connection.open(v1.dbPath, { encryptionPassword: 'PassNew!22' });
    const bm = new BackupManager({ backupDir: path.join(v1.vaultDir, 'backups') });
    const bak = bm.createBackup({ backupType: 'local', vaultId: 'vault_enc_sync' });
    connection.close();

    const wrongCheck = await bm.verifyBackupAsync(bak.path, 'WrongPw!99');
    assert.strictEqual(wrongCheck.valid, false, 'Wrong password must fail deep encrypted backup verification');
    const rightCheck = await bm.verifyBackupAsync(bak.path, 'PassNew!22');
    assert.strictEqual(rightCheck.valid, true);
    assert.strictEqual(rightCheck.integrityCheck, 'ok', 'Right password must run full PRAGMA integrity_check');
    console.log('PASS 3: Encrypted backup deep PRAGMA integrity_check works with password.');

    // 4. Encrypted <-> Encrypted 2-way sync (different passwords!) + per-record conflict decisions
    const v2 = await seedEncryptedVault(path.join(base, 'enc2'), 'vault_enc_sync', 'PassTwo!33');

    await connection.open(v1.dbPath, { encryptionPassword: 'PassNew!22' });
    let d1 = connection.getDb();
    d1.prepare("INSERT INTO customers (customer_id, name, phone1, city) VALUES ('CUST-0001', 'Alpha', '9000000001', 'Mumbai')").run();
    d1.prepare("INSERT INTO customers (customer_id, name, phone1, city) VALUES ('CUST-0002', 'Beta', '9000000002', 'Pune')").run();
    d1.prepare("INSERT INTO customers (customer_id, name, phone1, city) VALUES ('CUST-0003', 'V1 Only', '9000000003', 'Nashik')").run();
    d1.flushSync({ strict: true });
    connection.close();

    await connection.open(v2.dbPath, { encryptionPassword: 'PassTwo!33' });
    let d2 = connection.getDb();
    d2.prepare("INSERT INTO customers (customer_id, name, phone1, city) VALUES ('CUST-0001', 'Alpha', '9000000001', 'Delhi')").run();
    d2.prepare("INSERT INTO customers (customer_id, name, phone1, city) VALUES ('CUST-0002', 'Beta', '9000000002', 'Jaipur')").run();
    d2.prepare("INSERT INTO customers (customer_id, name, phone1, city) VALUES ('CUST-0004', 'V2 Only', '9000000004', 'Indore')").run();
    d2.flushSync({ strict: true });
    connection.close();

    // Verify sync refuses without passwords
    await assert.rejects(() => vaultSyncService.previewSync(v1.dbPath, v2.dbPath), /encrypted/i);

    const preview = await vaultSyncService.previewSync(v1.dbPath, v2.dbPath, {
      localPassword: 'PassNew!22',
      remotePassword: 'PassTwo!33'
    });
    assert.strictEqual(preview.localEncrypted, true);
    assert.strictEqual(preview.remoteEncrypted, true);
    assert.strictEqual(preview.summary.conflicts, 2);

    // Per-record conflict decisions: CUST-0001 keeps remote (Delhi), CUST-0002 keeps local (Pune)
    const syncRes = await vaultSyncService.executeSync(v1.dbPath, v2.dbPath, {
      localPassword: 'PassNew!22',
      remotePassword: 'PassTwo!33',
      conflictPolicy: 'skip',
      conflictDecisions: {
        'customers:cust-0001': 'keep_remote',
        'customers:cust-0002': 'keep_local'
      }
    });
    assert.strictEqual(syncRes.success, true);
    assert.strictEqual(vaultCrypto.isEncryptedFile(v1.dbPath), true, 'Synced v1 must remain encrypted');
    assert.strictEqual(vaultCrypto.isEncryptedFile(v2.dbPath), true, 'Synced v2 must remain encrypted');

    await connection.open(v1.dbPath, { encryptionPassword: 'PassNew!22' });
    assert.strictEqual(connection.getDb().prepare('SELECT COUNT(*) as c FROM customers').get().c, 4);
    assert.strictEqual(connection.getDb().prepare("SELECT city FROM customers WHERE customer_id = 'CUST-0001'").get().city, 'Delhi');
    assert.strictEqual(connection.getDb().prepare("SELECT city FROM customers WHERE customer_id = 'CUST-0002'").get().city, 'Pune');
    connection.close();

    await connection.open(v2.dbPath, { encryptionPassword: 'PassTwo!33' });
    assert.strictEqual(connection.getDb().prepare('SELECT COUNT(*) as c FROM customers').get().c, 4);
    assert.strictEqual(connection.getDb().prepare("SELECT city FROM customers WHERE customer_id = 'CUST-0001'").get().city, 'Delhi');
    assert.strictEqual(connection.getDb().prepare("SELECT city FROM customers WHERE customer_id = 'CUST-0002'").get().city, 'Pune');
    connection.close();
    console.log('PASS 4: Encrypted <-> Encrypted 2-way sync + per-record conflict decisions verified.');

    // 5. Encrypted inspectDb + ledger_snapshot.json import (idempotent)
    const encInfo = await inspectDb(v1.dbPath, 'PassNew!22');
    assert.strictEqual(encInfo.integrityCheck, 'ok');
    assert.strictEqual(encInfo.customers, 4);

    const snapPath = path.join(base, 'ledger_snapshot.json');
    fs.writeFileSync(snapPath, JSON.stringify({
      customers: [
        { customer_id: 'CUST-0001', name: 'Duplicate Skip', phone1: '9000000001' },
        { customer_id: 'CUST-0099', name: 'Recovered From Snap', phone1: '9000000099' }
      ],
      bills: [],
      girvi_loans: []
    }));

    const snapRes = await importLedgerSnapshot(v1.dbPath, snapPath, 'PassNew!22');
    assert.strictEqual(snapRes.imported.customers, 1, 'Should import only the missing customer');
    assert.ok(fs.existsSync(snapRes.safetyBackupPath), 'Pre-snapshot backup must exist');

    const snapAgain = await importLedgerSnapshot(v1.dbPath, snapPath, 'PassNew!22');
    assert.strictEqual(snapAgain.imported.customers, 0, 'Repeat snapshot import must be idempotent');
    console.log('PASS 5: Encrypted recovery inspection & idempotent ledger_snapshot.json import verified.');

    console.log('\n========================================================');
    console.log('  ALL 5/5 FINAL HARDENING TESTS PASSED!');
    console.log('========================================================\n');
  } finally {
    try { connection.close(); } catch (_) {}
    try { fs.rmSync(base, { recursive: true, force: true }); } catch (_) {}
  }
}

run()
  .then(() => process.exit(0))
  .catch(err => {
    console.error('\nFINAL HARDENING TEST FAILED:', err);
    process.exit(1);
  });
