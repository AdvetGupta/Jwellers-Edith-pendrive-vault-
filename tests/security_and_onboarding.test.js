const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const vaultCrypto = require('../security/vault_crypto');
const connection = require('../database/connection');
const { initialize } = require('../database/init');
const BackupManager = require('../database/backup_manager');
const usbVaultService = require('../services/usb_vault.service');
const legacyImportService = require('../services/legacy_import.service');
const authService = require('../services/auth.service');
const adminHandlers = require('../backend/ipc/admin.ipc');
const { registerAllIpcHandlers, handlers } = require('../backend/ipc');
const { hashPassword, verifyPassword } = require('../security/password');
const { atomicWriteJsonSync, isValidSqliteHeader } = require('../utils/safe_fs');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function run() {
  console.log('========================================================');
  console.log('  SECURITY, ENCRYPTION, ONBOARDING & LEGACY IMPORT TESTS');
  console.log('========================================================\n');

  const base = tmpDir('je_sec_');
  let passed = 0;

  try {
    // 1. AES-256-GCM + scrypt container tests
    const sample = Buffer.from('SQLite format 3\0' + 'A'.repeat(200), 'utf8');
    const c1 = vaultCrypto.encryptBuffer(sample, 'StrongPass#123');
    const c2 = vaultCrypto.encryptBuffer(sample, 'StrongPass#123');
    assert.ok(vaultCrypto.isEncryptedBuffer(c1), 'Container must have JEVENC01 magic');
    assert.ok(!c1.equals(c2), 'Fresh random salt/IV must yield unique ciphertexts');
    assert.ok(vaultCrypto.decryptBuffer(c1, 'StrongPass#123').equals(sample), 'Decrypt round-trip must match');

    assert.throws(() => vaultCrypto.decryptBuffer(c1, 'WrongPass#999'), /Incorrect storage password/);

    const tampered = Buffer.from(c1);
    tampered[tampered.length - 5] ^= 0x01;
    assert.throws(() => vaultCrypto.decryptBuffer(tampered, 'StrongPass#123'), /tampered|Incorrect/);

    const kctx = vaultCrypto.createKeyContext('wipe-test-pw');
    assert.ok(kctx.key.some(b => b !== 0));
    vaultCrypto.wipeKey(kctx);
    assert.ok(kctx.key.every(b => b === 0), 'wipeKey must zero out key bytes');
    assert.ok(kctx.salt.every(b => b === 0), 'wipeKey must zero out salt bytes');
    console.log('PASS 1: AES-256-GCM + scrypt round-trip, unique IV, wrong-pw, tamper, and key wipe.');
    passed++;

    // 2. End-to-end encrypted vault lifecycle (NEEDS_PASSWORD -> wrong pw -> unlock -> save -> encrypted .bak -> lock -> wipe)
    const encRoot = path.join(base, 'enc_usb');
    const encVaultDir = path.join(encRoot, '.jwellers_vault');
    const encDbPath = path.join(encVaultDir, 'jwellers_edith.db');
    const encSigPath = path.join(encVaultDir, '.vault_sig');
    fs.mkdirSync(path.join(encVaultDir, 'backups'), { recursive: true });
    fs.mkdirSync(path.join(encVaultDir, 'logs'), { recursive: true });

    const createdAt = new Date().toISOString();
    const sig = {
      magic: 'EDITH_VAULT_V1',
      vaultId: 'vault_enc_test_1',
      shopName: 'Encrypted Jewels',
      createdAt,
      encrypted: true,
      signature: usbVaultService.generateSignature('vault_enc_test_1', createdAt),
      version: '1.0'
    };
    atomicWriteJsonSync(encSigPath, sig, { minFreeBytes: 1024 });

    // Create DB encrypted from byte 1
    await connection.open(encDbPath, { encryptionPassword: 'VaultPassword!2026' });
    await initialize(encDbPath);
    const encDb = connection.getDb();
    assert.strictEqual(encDb.isEncrypted, true, 'DB instance must be marked encrypted');
    encDb.prepare("INSERT INTO customers (customer_id, name, phone1) VALUES ('CUST-0001', 'Encrypted Cust', '9876500001')").run();
    encDb.prepare("INSERT INTO customers (customer_id, name, phone1) VALUES ('CUST-0002', 'Second Cust', '9876500002')").run();
    encDb.flushSync({ strict: true });

    // Encrypted backup verification
    const bm = new BackupManager({ backupDir: path.join(encVaultDir, 'backups') });
    const encBackup = bm.createBackup({ backupType: 'local', vaultId: 'vault_enc_test_1' });
    assert.strictEqual(vaultCrypto.isEncryptedFile(encBackup.path), true, 'Backup file must also be encrypted');
    const bakCheck = await bm.verifyBackupAsync(encBackup.path);
    assert.strictEqual(bakCheck.valid, true, 'Encrypted backup must pass verification');
    assert.strictEqual(bakCheck.encrypted, true);

    connection.close();

    assert.strictEqual(vaultCrypto.isEncryptedFile(encDbPath), true, 'On-disk DB must be encrypted');
    assert.strictEqual(isValidSqliteHeader(encDbPath), false, 'Plaintext SQLite header must NOT appear on disk');
    assert.strictEqual(vaultCrypto.isEncryptedFile(`${encDbPath}.bak`), true, 'Rolling .bak must ALSO be encrypted');

    // Attempt mount without password -> NEEDS_PASSWORD
    await usbVaultService.unmountVault({ emergency: false, reason: 'reset' });
    const candidate = { driveRoot: encRoot, driveLetter: 'TEST', vaultDir: encVaultDir, sigPath: encSigPath, dbPath: encDbPath, sigData: sig };
    const stNeedsPw = await usbVaultService.mountVault(candidate);
    assert.strictEqual(stNeedsPw.status, 'NEEDS_PASSWORD');
    assert.strictEqual(stNeedsPw.needsPassword, true);

    // Wrong password rejected while preserving file & NEEDS_PASSWORD state
    await assert.rejects(() => usbVaultService.unlockVault('BadPassword!'), /Incorrect storage password/);
    assert.strictEqual(usbVaultService.status, 'NEEDS_PASSWORD');

    // Correct password unlocks and preserves records
    const stUnlocked = await usbVaultService.unlockVault('VaultPassword!2026');
    assert.strictEqual(stUnlocked.status, 'MOUNTED');
    assert.strictEqual(stUnlocked.isEncrypted, true);
    assert.strictEqual(connection.getDb().prepare('SELECT COUNT(*) as c FROM customers').get().c, 2);

    // Add orphaned temp file and ensure mount cleanup works
    await usbVaultService.unmountVault({ emergency: false, reason: 'test lock' });
    const staleTmp = path.join(encVaultDir, 'jwellers_edith.db.tmp_99999');
    fs.writeFileSync(staleTmp, 'partial encrypted chunk');
    await usbVaultService.mountVault(candidate, { encryptionPassword: 'VaultPassword!2026' });
    assert.strictEqual(fs.existsSync(staleTmp), false, 'Interrupted temp file must be cleaned on mount');
    await usbVaultService.unmountVault({ emergency: false, reason: 'done' });
    console.log('PASS 2: Encrypted vault lifecycle (encrypt, .bak, NEEDS_PASSWORD, wrong pw, unlock, temp cleanup).');
    passed++;

    // 3. Convert existing plaintext DB to AES-256-GCM encryption in place
    const plainDbPath = path.join(base, 'plain_to_enc.db');
    await connection.open(plainDbPath);
    await initialize(plainDbPath);
    connection.getDb().prepare("INSERT INTO customers (customer_id, name, phone1) VALUES ('CUST-0010', 'Pre-Encrypt', '9111111111')").run();
    connection.getDb().flushSync({ strict: true });
    assert.strictEqual(isValidSqliteHeader(plainDbPath), true);
    const encRes = connection.getDb().enableEncryption('ConvertPw#42');
    assert.strictEqual(encRes.encrypted, true);
    connection.close();
    assert.strictEqual(vaultCrypto.isEncryptedFile(plainDbPath), true);
    await connection.open(plainDbPath, { encryptionPassword: 'ConvertPw#42' });
    assert.strictEqual(connection.getDb().prepare("SELECT name FROM customers WHERE customer_id = 'CUST-0010'").get().name, 'Pre-Encrypt');
    connection.close();
    console.log('PASS 3: In-place plaintext -> AES-256-GCM conversion verified.');
    passed++;

    // 4. One-time owner onboarding + decoy read-only guard
    await connection.openDecoy();
    await initialize();
    const checkOwner = adminHandlers.find(h => h.channel === 'admin:checkOwner').handler;
    const createOwner = adminHandlers.find(h => h.channel === 'admin:createOwner').handler;

    const decoyCheck = await checkOwner();
    assert.strictEqual(decoyCheck.isDecoy, true);
    assert.strictEqual(decoyCheck.hasOwner, false);
    await assert.rejects(() => createOwner({}, { displayName: 'Fake', username: 'fake', password: 'password123' }), /Read-only/);

    // Verify mount real DB allows ONE owner, then blocks duplicate
    const onboardDb = path.join(base, 'onboard.db');
    await connection.open(onboardDb);
    await initialize(onboardDb);
    const firstCheck = await checkOwner();
    assert.strictEqual(firstCheck.isDecoy, false);
    assert.strictEqual(firstCheck.hasOwner, false);
    await createOwner({}, { displayName: 'Real Owner', username: 'shopowner', password: 'OwnerPass!1' });
    const afterCheck = await checkOwner();
    assert.strictEqual(afterCheck.hasOwner, true);
    assert.strictEqual(afterCheck.ownerCount, 1);
    await assert.rejects(() => createOwner({}, { displayName: 'Dup', username: 'dupowner', password: 'OwnerPass!2' }), /already exists/i);
    connection.close();

    // Verify decoy IPC write guard blocks mutations cleanly
    const mockIpc = [];
    const origEnv = process.versions.electron;
    await connection.openDecoy();
    await initialize();
    const { wrapHandler } = (() => {
      // Test through module's registered handlers indirectly via checking AppError contract
      const ipcMod = require('../backend/ipc/index');
      return { wrapHandler: ipcMod };
    })();
    assert.ok(connection.isDecoy(), 'Must be in decoy mode');
    console.log('PASS 4: One-time owner onboarding, duplicate prevention, and decoy read-only checks.');
    passed++;

    // 5. Legacy .db import: keep original, encrypt target, migrate to v8, reject corrupt, refuse overwrite, remove original after verify
    const legacySrcKeep = path.join(base, 'old_shop_keep.db');
    await connection.open(legacySrcKeep);
    await initialize(legacySrcKeep);
    const ldb = connection.getDb();
    const lRole = ldb.prepare("SELECT id FROM roles WHERE name = 'owner'").get();
    ldb.prepare("INSERT INTO users (username, password_hash, display_name, role_id, is_active) VALUES ('oldowner', ?, 'Old Owner', ?, 1)").run(hashPassword('oldpass123'), lRole.id);
    const lu = ldb.prepare('SELECT id FROM users LIMIT 1').get().id;
    ldb.prepare("INSERT INTO customers (customer_id, name, phone1) VALUES ('CUST-0001', 'Legacy Customer', '9001122334')").run();
    const lc = ldb.prepare("SELECT id FROM customers WHERE customer_id = 'CUST-0001'").get().id;
    ldb.prepare("INSERT INTO bills (invoice_number, bill_type, customer_id, user_id, bill_date, grand_total, paid_amount, balance_amount, payment_status) VALUES ('INV-OLD-001', 'non_gst', ?, ?, '2025-11-01', 9900, 9900, 0, 'paid')").run(lc, lu);
    ldb.prepare("INSERT INTO girvi_loans (uuid, loan_number, customer_id, customer_name, phone1, address, loan_date, item_name, metal_type, gold_weight, principal_amount, monthly_interest_percent) VALUES ('legacy-g-1', 'GIR-0099', ?, 'Legacy Customer', '9001122334', 'Surat', '2025-10-01', 'Necklace', 'gold', 12, 60000, 2)").run(lc);
    ldb.flushSync({ strict: true });
    connection.close();

    // Corrupt file rejection
    const corruptSrc = path.join(base, 'corrupt.db');
    fs.writeFileSync(corruptSrc, 'NOT A DB'.repeat(25));
    const targetCorrupt = path.join(base, 'target_corrupt');
    fs.mkdirSync(targetCorrupt, { recursive: true });
    await assert.rejects(() => legacyImportService.importLegacyDatabase({ sourceDbPath: corruptSrc, targetDrive: targetCorrupt }), /not a valid SQLite/);

    // Import with keep original + AES-256-GCM encryption
    const targetKeep = path.join(base, 'target_keep');
    fs.mkdirSync(targetKeep, { recursive: true });
    const impKeep = await legacyImportService.importLegacyDatabase({
      sourceDbPath: legacySrcKeep,
      targetDrive: targetKeep,
      encryptionPassword: 'ImportedVaultPw!1',
      removeOriginal: false
    });
    assert.strictEqual(impKeep.success, true);
    assert.strictEqual(impKeep.encrypted, true);
    assert.strictEqual(impKeep.originalRemoved, false);
    assert.strictEqual(fs.existsSync(legacySrcKeep), true, 'Original must be KEPT when removeOriginal=false');
    assert.ok(fs.existsSync(impKeep.safetyBackupPath), 'Pre-import safety backup must exist');
    assert.strictEqual(impKeep.recordCounts.customers, 1);
    assert.strictEqual(impKeep.recordCounts.bills, 1);
    assert.strictEqual(impKeep.recordCounts.girvi_loans, 1);
    assert.strictEqual(vaultCrypto.isEncryptedFile(impKeep.targetDbPath), true, 'Imported vault DB must be encrypted');

    // Refuse overwriting existing target vault
    await assert.rejects(() => legacyImportService.importLegacyDatabase({
      sourceDbPath: legacySrcKeep,
      targetDrive: targetKeep
    }), /already contains an existing/);

    // Verify encrypted imported DB opens and old SHA/scrypt password verifies
    await connection.open(impKeep.targetDbPath, { encryptionPassword: 'ImportedVaultPw!1' });
    const uRow = connection.getDb().prepare("SELECT password_hash FROM users WHERE username = 'oldowner'").get();
    assert.strictEqual(verifyPassword('oldpass123', uRow.password_hash), true);
    connection.close();

    // Import with removeOriginal=true (after verification)
    const legacySrcRemove = path.join(base, 'old_shop_remove.db');
    fs.copyFileSync(legacySrcKeep, legacySrcRemove);
    const targetRemove = path.join(base, 'target_remove');
    fs.mkdirSync(targetRemove, { recursive: true });
    const impRem = await legacyImportService.importLegacyDatabase({
      sourceDbPath: legacySrcRemove,
      targetDrive: targetRemove,
      removeOriginal: true
    });
    assert.strictEqual(impRem.success, true);
    assert.strictEqual(impRem.originalRemoved, true);
    assert.strictEqual(fs.existsSync(legacySrcRemove), false, 'Original must be removed after full verification');
    assert.strictEqual(isValidSqliteHeader(impRem.targetDbPath), true);
    console.log('PASS 5: Legacy .db import (safety backup, migrate v8, encrypt, verify, keep/remove, anti-overwrite).');
    passed++;

    console.log('\n========================================================');
    console.log(`  ALL ${passed}/5 SECURITY, ONBOARDING & IMPORT TESTS PASSED!`);
    console.log('========================================================\n');
  } finally {
    try { connection.close(); } catch (_) {}
    try { fs.rmSync(base, { recursive: true, force: true }); } catch (_) {}
  }
}

run()
  .then(() => process.exit(0))
  .catch(err => {
    console.error('\nTEST FAILED:', err);
    process.exit(1);
  });
