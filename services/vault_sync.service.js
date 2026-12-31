/**
 * Two-Way Safe Synchronization & Conflict Detection Engine
 *
 * Designed for Zero-PC-Footprint Pendrive Vaults:
 * - Syncs between two Pendrive Vault databases (or Vault <-> external DB export)
 * - Never blindly replaces one dataset with another
 * - Matches records by permanent unique keys (UUID / business IDs), never raw auto-increment IDs
 * - Preserves foreign-key relationships via old-ID -> new-ID remapping
 * - Tracks tombstones (is_deleted / deleted_at) and detects delete-vs-modify conflicts
 * - Never assumes the newest timestamp automatically wins
 * - Creates verified pre-sync safety backups of both sides before modifying anything
 * - Runs merges inside transactions and verifies integrity before atomic fsync writes
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const initSqlJs = require('sql.js');
const BackupManager = require('../database/backup_manager');
const logger = require('../logging/logger');
const {
  isValidSqliteBuffer,
  isValidSqliteHeader,
  ensureWritableDir,
  getAvailableBytes,
  atomicWriteBufferSync,
  atomicWriteJsonSync
} = require('../utils/safe_fs');
const {
  isEncryptedBuffer,
  isEncryptedFile,
  readEncryptionSalt,
  createKeyContext,
  encryptBuffer,
  decryptBuffer,
  wipeKey,
  isValidVaultPayloadFile
} = require('../security/vault_crypto');

function loadVaultDbBytes(filePath, password = null, providedKeyCtx = null) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Database file not found: ${filePath}`);
  }
  const rawBuf = fs.readFileSync(filePath);
  if (isEncryptedBuffer(rawBuf)) {
    let keyCtx = providedKeyCtx
      ? { key: Buffer.from(providedKeyCtx.key), salt: Buffer.from(providedKeyCtx.salt) }
      : null;
    if (!keyCtx && password) {
      keyCtx = createKeyContext(password, readEncryptionSalt(rawBuf));
    }
    if (!keyCtx) {
      const err = new Error(`Database ${path.basename(filePath)} is encrypted. Password is required for sync.`);
      err.code = 'VAULT_ENCRYPTED';
      throw err;
    }
    try {
      const plainBuf = decryptBuffer(rawBuf, keyCtx);
      if (!isValidSqliteBuffer(plainBuf)) {
        wipeKey(keyCtx);
        throw new Error(`Decrypted payload from ${filePath} is not a valid SQLite database.`);
      }
      return { plainBuf, encrypted: true, keyCtx };
    } catch (err) {
      wipeKey(keyCtx);
      throw err;
    }
  }

  if (!isValidSqliteHeader(filePath)) {
    throw new Error(`Database is missing or corrupted: ${filePath}`);
  }
  return { plainBuf: rawBuf, encrypted: false, keyCtx: null };
}

function resolveConflictAction(table, key, defaultPolicy, conflictDecisions) {
  if (conflictDecisions && typeof conflictDecisions === 'object') {
    const exact = conflictDecisions[`${table}:${key}`];
    if (exact === 'keep_local' || exact === 'keep_remote' || exact === 'skip') {
      return exact;
    }
  }
  return defaultPolicy || 'skip';
}

const SYNC_HISTORY_FILE = 'sync_history.json';
const IGNORED_DIFF_COLS = new Set(['id', 'created_at', 'updated_at', 'migration_batch_id']);

function normalizeVal(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v * 10000) / 10000 : null;
  if (typeof v === 'string') return v.trim();
  return v;
}

function normStr(v) {
  return String(v === undefined || v === null ? '' : v).trim().toLowerCase();
}

function getTableColumns(db, table) {
  const cols = [];
  try {
    const stmt = db.prepare(`PRAGMA table_info(${table})`);
    while (stmt.step()) {
      const r = stmt.getAsObject();
      if (r.name) cols.push(r.name);
    }
    stmt.free();
  } catch (_) {}
  return cols;
}

function queryAll(db, sql, params = []) {
  const rows = [];
  try {
    const stmt = db.prepare(sql);
    if (params.length > 0) stmt.bind(params);
    while (stmt.step()) rows.push(stmt.getAsObject());
    stmt.free();
  } catch (_) {}
  return rows;
}

function queryOne(db, sql, params = []) {
  try {
    const stmt = db.prepare(sql);
    if (params.length > 0) stmt.bind(params);
    const row = stmt.step() ? stmt.getAsObject() : null;
    stmt.free();
    return row;
  } catch (_) {
    return null;
  }
}

function checkRawIntegrity(db) {
  try {
    const rows = queryAll(db, 'PRAGMA integrity_check');
    const first = rows[0] ? Object.values(rows[0])[0] : 'error';
    const fkRows = queryAll(db, 'PRAGMA foreign_key_check');
    return {
      ok: rows.length === 1 && first === 'ok' && fkRows.length === 0,
      integrityCheck: first,
      foreignKeyErrors: fkRows
    };
  } catch (err) {
    return { ok: false, integrityCheck: err.message, foreignKeyErrors: [] };
  }
}

function readSiblingVaultSig(dbPath) {
  try {
    const sigPath = path.join(path.dirname(dbPath), '.vault_sig');
    if (fs.existsSync(sigPath)) {
      return JSON.parse(fs.readFileSync(sigPath, 'utf8'));
    }
  } catch (_) {}
  return null;
}

function getDefaultUserId(db) {
  const owner = queryOne(db, "SELECT u.id FROM users u LEFT JOIN roles r ON r.id = u.role_id WHERE r.name = 'owner' ORDER BY u.id ASC LIMIT 1");
  if (owner) return owner.id;
  const anyUser = queryOne(db, 'SELECT id FROM users ORDER BY id ASC LIMIT 1');
  return anyUser ? anyUser.id : null;
}

function compareRows(localRow, remoteRow, cols, fkCols = new Set()) {
  const differingFields = [];
  let deleteConflict = false;

  const localDeleted = Number(localRow.is_deleted || 0) === 1;
  const remoteDeleted = Number(remoteRow.is_deleted || 0) === 1;

  for (const col of cols) {
    if (IGNORED_DIFF_COLS.has(col) || fkCols.has(col)) continue;
    const lv = normalizeVal(localRow[col]);
    const rv = normalizeVal(remoteRow[col]);
    if (lv !== rv) {
      differingFields.push({ field: col, localValue: lv, remoteValue: rv });
    }
  }

  if (localDeleted !== remoteDeleted) {
    deleteConflict = true;
  }

  return { differingFields, deleteConflict };
}

function insertRow(db, table, row, cols) {
  const insertCols = cols.filter(c => c !== 'id' && Object.prototype.hasOwnProperty.call(row, c));
  const placeholders = insertCols.map(() => '?').join(', ');
  const values = insertCols.map(c => (row[c] === undefined ? null : row[c]));
  const stmt = db.prepare(`INSERT INTO ${table} (${insertCols.join(', ')}) VALUES (${placeholders})`);
  stmt.bind(values);
  stmt.step();
  stmt.free();
  const idRow = queryOne(db, 'SELECT last_insert_rowid() as id');
  return idRow ? idRow.id : null;
}

function updateRowById(db, table, id, row, cols, fkCols = new Set()) {
  const updateCols = cols.filter(c => c !== 'id' && c !== 'created_at' && !fkCols.has(c) && Object.prototype.hasOwnProperty.call(row, c));
  if (updateCols.length === 0) return;
  const setClause = updateCols.map(c => `${c} = ?`).join(', ');
  const values = updateCols.map(c => (row[c] === undefined ? null : row[c]));
  values.push(id);
  const stmt = db.prepare(`UPDATE ${table} SET ${setClause} WHERE id = ?`);
  stmt.bind(values);
  stmt.step();
  stmt.free();
}

function buildKeyMaps(db) {
  return {
    customers: new Map(),   // localId -> remoteId / key lookup
    suppliers: new Map(),
    products: new Map(),
    bills: new Map(),
    payments: new Map(),
    girvi_loans: new Map()
  };
}

function getRecordKeyFunctions() {
  return {
    customers: (r) => normStr(r.customer_id),
    suppliers: (r) => r.supplier_id ? `sid:${normStr(r.supplier_id)}` : `np:${normStr(r.name)}|${normStr(r.phone)}`,
    products: (r) => `${normStr(r.product_name)}|${normStr(r.metal)}|${normStr(r.purity)}`,
    bills: (r) => normStr(r.invoice_number),
    instant_bills: (r) => normStr(r.invoice_number),
    girvi_loans: (r) => r.uuid ? `uuid:${normStr(r.uuid)}` : `ln:${normStr(r.loan_number)}`,
    girvi_transactions: (r) => r.uuid ? `uuid:${normStr(r.uuid)}` : null
  };
}

function billItemKey(row, mappedBillInvoice) {
  return `${normStr(mappedBillInvoice)}|${normStr(row.item_type)}|${normStr(row.description)}|${normalizeVal(row.net_weight)}|${normalizeVal(row.total)}|${normalizeVal(row.sort_order)}`;
}

function instantBillItemKey(row, mappedBillInvoice) {
  return `${normStr(mappedBillInvoice)}|${normStr(row.item_type)}|${normStr(row.description)}|${normalizeVal(row.net_weight)}|${normalizeVal(row.total)}|${normalizeVal(row.sort_order)}`;
}

function paymentKey(row, customerCode) {
  return `${normStr(customerCode)}|${normStr(row.payment_date)}|${normalizeVal(row.amount)}|${normStr(row.payment_method)}|${normStr(row.type)}|${normStr(row.reference_number)}`;
}

function khataKey(row, customerCode) {
  return `${normStr(customerCode)}|${normStr(row.transaction_date)}|${normStr(row.transaction_type)}|${normalizeVal(row.debit)}|${normalizeVal(row.credit)}|${normalizeVal(row.balance)}|${normStr(row.notes)}`;
}

function checkIdentityCompatibility(localDbPath, remoteDbPath, localDb, remoteDb, allowCrossVault = false) {
  const localSig = readSiblingVaultSig(localDbPath);
  const remoteSig = readSiblingVaultSig(remoteDbPath);
  const localShop = queryOne(localDb, 'SELECT shop_name, gst_number FROM shop_settings WHERE id = 1');
  const remoteShop = queryOne(remoteDb, 'SELECT shop_name, gst_number FROM shop_settings WHERE id = 1');

  const warnings = [];
  let blocked = false;
  let reason = null;

  if (localSig?.vaultId && remoteSig?.vaultId && localSig.vaultId !== remoteSig.vaultId) {
    warnings.push(`Different vault IDs (${localSig.vaultId} vs ${remoteSig.vaultId})`);
    if (!allowCrossVault) {
      blocked = true;
      reason = `Cross-vault sync blocked: source (${localSig.vaultId}) and target (${remoteSig.vaultId}) have different vault IDs. Pass allowCrossVault=true to confirm merging different vaults.`;
    }
  }

  if (
    localShop?.gst_number && remoteShop?.gst_number &&
    normStr(localShop.gst_number) !== normStr(remoteShop.gst_number)
  ) {
    warnings.push(`Different GST numbers (${localShop.gst_number} vs ${remoteShop.gst_number})`);
    if (!allowCrossVault) {
      blocked = true;
      reason = `Cross-account sync blocked: GST numbers do not match (${localShop.gst_number} vs ${remoteShop.gst_number}).`;
    }
  }

  return {
    compatible: !blocked,
    reason,
    warnings,
    localVaultId: localSig?.vaultId || null,
    remoteVaultId: remoteSig?.vaultId || null,
    localShopName: localShop?.shop_name || null,
    remoteShopName: remoteShop?.shop_name || null
  };
}

class VaultSyncService {
  /**
   * Dry-run preview comparing two SQLite database files without modifying either.
   */
  async previewSync(localDbPath, remoteDbPath, options = {}) {
    if (!localDbPath || !remoteDbPath) {
      throw new Error('Both source and target database paths are required.');
    }
    if (path.resolve(localDbPath) === path.resolve(remoteDbPath)) {
      throw new Error('Cannot synchronize a database with itself.');
    }

    const localLoaded = loadVaultDbBytes(localDbPath, options.localPassword || options.password || null, options.localKeyCtx || null);
    let remoteLoaded = null;
    try {
      remoteLoaded = loadVaultDbBytes(remoteDbPath, options.remotePassword || options.password || null, options.remoteKeyCtx || null);
    } catch (err) {
      wipeKey(localLoaded.keyCtx);
      throw err;
    }

    const SQL = await initSqlJs();
    const localDb = new SQL.Database(localLoaded.plainBuf);
    const remoteDb = new SQL.Database(remoteLoaded.plainBuf);

    try {
      const localCheck = checkRawIntegrity(localDb);
      const remoteCheck = checkRawIntegrity(remoteDb);
      if (!localCheck.ok) {
        throw new Error(`Source database failed integrity check: ${localCheck.integrityCheck}`);
      }
      if (!remoteCheck.ok) {
        throw new Error(`Target database failed integrity check: ${remoteCheck.integrityCheck}`);
      }

      const identity = checkIdentityCompatibility(localDbPath, remoteDbPath, localDb, remoteDb, !!options.allowCrossVault);
      const keyFns = getRecordKeyFunctions();

      const additionsToLocal = [];
      const additionsToRemote = [];
      const conflicts = [];
      const deletions = [];

      const entityTables = [
        { name: 'customers', fkCols: new Set(['membership_level_id']) },
        { name: 'suppliers', fkCols: new Set() },
        { name: 'products', fkCols: new Set(['category_id', 'product_type_id', 'supplier_id']) },
        { name: 'bills', fkCols: new Set(['customer_id', 'user_id']) },
        { name: 'instant_bills', fkCols: new Set(['user_id']) },
        { name: 'girvi_loans', fkCols: new Set(['customer_id']) }
      ];

      for (const spec of entityTables) {
        const cols = getTableColumns(localDb, spec.name);
        if (cols.length === 0 || getTableColumns(remoteDb, spec.name).length === 0) continue;

        const keyFn = keyFns[spec.name];
        const lRows = queryAll(localDb, `SELECT * FROM ${spec.name}`);
        const rRows = queryAll(remoteDb, `SELECT * FROM ${spec.name}`);

        const lMap = new Map(lRows.map(r => [keyFn(r), r]));
        const rMap = new Map(rRows.map(r => [keyFn(r), r]));

        for (const [k, rRow] of rMap.entries()) {
          if (!k) continue;
          if (!lMap.has(k)) {
            additionsToLocal.push({ table: spec.name, key: k, record: rRow });
            if (Number(rRow.is_deleted || 0) === 1) {
              deletions.push({ table: spec.name, key: k, side: 'remote_tombstone' });
            }
          }
        }

        for (const [k, lRow] of lMap.entries()) {
          if (!k) continue;
          if (!rMap.has(k)) {
            additionsToRemote.push({ table: spec.name, key: k, record: lRow });
            if (Number(lRow.is_deleted || 0) === 1) {
              deletions.push({ table: spec.name, key: k, side: 'local_tombstone' });
            }
          } else {
            const rRow = rMap.get(k);
            const diff = compareRows(lRow, rRow, cols, spec.fkCols);
            if (diff.differingFields.length > 0 || diff.deleteConflict) {
              conflicts.push({
                table: spec.name,
                key: k,
                deleteConflict: diff.deleteConflict,
                differingFields: diff.differingFields,
                localUpdatedAt: lRow.updated_at || lRow.created_at || null,
                remoteUpdatedAt: rRow.updated_at || rRow.created_at || null
              });
              if (diff.deleteConflict) {
                deletions.push({
                  table: spec.name,
                  key: k,
                  side: Number(lRow.is_deleted || 0) === 1 ? 'local_deleted_vs_remote_active' : 'remote_deleted_vs_local_active'
                });
              }
            }
          }
        }
      }

      // Check child/transaction tables
      const countDiffChild = (tableName, keyBuilder) => {
        const lSet = new Set(queryAll(localDb, `SELECT * FROM ${tableName}`).map(r => keyBuilder(r, localDb)).filter(Boolean));
        const rRows = queryAll(remoteDb, `SELECT * FROM ${tableName}`);
        const lRows = queryAll(localDb, `SELECT * FROM ${tableName}`);
        const rSet = new Set(rRows.map(r => keyBuilder(r, remoteDb)).filter(Boolean));

        for (const r of rRows) {
          const k = keyBuilder(r, remoteDb);
          if (k && !lSet.has(k)) additionsToLocal.push({ table: tableName, key: k });
        }
        for (const l of lRows) {
          const k = keyBuilder(l, localDb);
          if (k && !rSet.has(k)) additionsToRemote.push({ table: tableName, key: k });
        }
      };

      // Lookup maps for natural child keys
      const buildCustLookup = (db) => new Map(queryAll(db, 'SELECT id, customer_id FROM customers').map(r => [r.id, r.customer_id]));
      const buildBillLookup = (db) => new Map(queryAll(db, 'SELECT id, invoice_number FROM bills').map(r => [r.id, r.invoice_number]));
      const lCust = buildCustLookup(localDb);
      const rCust = buildCustLookup(remoteDb);
      const lBill = buildBillLookup(localDb);
      const rBill = buildBillLookup(remoteDb);
      const buildInstantBillLookup = (db) => new Map(queryAll(db, 'SELECT id, invoice_number FROM instant_bills').map(r => [r.id, r.invoice_number]));
      const lInstantBill = buildInstantBillLookup(localDb);
      const rInstantBill = buildInstantBillLookup(remoteDb);

      countDiffChild('bill_items', (row, db) => billItemKey(row, (db === localDb ? lBill : rBill).get(row.bill_id)));
      if (getTableColumns(localDb, 'instant_bill_items').length > 0 && getTableColumns(remoteDb, 'instant_bill_items').length > 0) {
        countDiffChild('instant_bill_items', (row, db) => instantBillItemKey(row, (db === localDb ? lInstantBill : rInstantBill).get(row.instant_bill_id)));
      }
      countDiffChild('payments', (row, db) => paymentKey(row, (db === localDb ? lCust : rCust).get(row.customer_id)));
      countDiffChild('khata_transactions', (row, db) => khataKey(row, (db === localDb ? lCust : rCust).get(row.customer_id)));
      countDiffChild('girvi_transactions', (row) => (row.uuid ? `uuid:${normStr(row.uuid)}` : null));

      return {
        previewId: 'sync_' + crypto.randomBytes(6).toString('hex'),
        compatible: identity.compatible,
        identity,
        integrity: { local: localCheck, remote: remoteCheck },
        summary: {
          additionsToLocal: additionsToLocal.length,
          additionsToRemote: additionsToRemote.length,
          conflicts: conflicts.length,
          deletions: deletions.length,
          totalChanges: additionsToLocal.length + additionsToRemote.length + conflicts.length
        },
        additionsToLocal: additionsToLocal.slice(0, 200),
        additionsToRemote: additionsToRemote.slice(0, 200),
        conflicts: conflicts.slice(0, 200),
        deletions: deletions.slice(0, 200),
        localEncrypted: localLoaded.encrypted,
        remoteEncrypted: remoteLoaded.encrypted
      };
    } finally {
      localDb.close();
      remoteDb.close();
      wipeKey(localLoaded.keyCtx);
      wipeKey(remoteLoaded.keyCtx);
    }
  }

  /**
   * Executes a verified, transactional, idempotent two-way merge between localDbPath and remoteDbPath.
   * Supports both plaintext and AES-256-GCM encrypted vaults (each side re-encrypted with its own key & fresh IV).
   *
   * conflictPolicy: 'skip' (default) | 'keep_local' | 'keep_remote'
   * conflictDecisions: optional per-record map { "<table>:<key>": "skip"|"keep_local"|"keep_remote" }
   */
  async executeSync(localDbPath, remoteDbPath, options = {}) {
    const conflictPolicy = options.conflictPolicy || 'skip';
    const conflictDecisions = options.conflictDecisions || null;
    const allowCrossVault = !!options.allowCrossVault;

    const preview = await this.previewSync(localDbPath, remoteDbPath, {
      allowCrossVault,
      localPassword: options.localPassword || options.password || null,
      remotePassword: options.remotePassword || options.password || null,
      localKeyCtx: options.localKeyCtx || null,
      remoteKeyCtx: options.remoteKeyCtx || null
    });
    if (!preview.compatible) {
      throw new Error(preview.identity.reason || 'Vault identity mismatch.');
    }

    const localDir = path.dirname(localDbPath);
    const remoteDir = path.dirname(remoteDbPath);
    ensureWritableDir(localDir);
    ensureWritableDir(remoteDir);

    const localSize = fs.statSync(localDbPath).size;
    const remoteSize = fs.statSync(remoteDbPath).size;
    const localFree = getAvailableBytes(localDir);
    const remoteFree = getAvailableBytes(remoteDir);
    const minNeeded = Math.max((localSize + remoteSize) * 3, 2 * 1024 * 1024);

    if (localFree !== null && localFree < minNeeded) {
      throw new Error(`Insufficient space on source drive (${(localFree / (1024 * 1024)).toFixed(2)} MB available).`);
    }
    if (remoteFree !== null && remoteFree < minNeeded) {
      throw new Error(`Insufficient space on target drive (${(remoteFree / (1024 * 1024)).toFixed(2)} MB available).`);
    }

    // 1. Mandatory verified pre-sync safety backups of BOTH sides (stays encrypted if source is encrypted!)
    const localBackupsDir = path.join(localDir, 'backups');
    const remoteBackupsDir = path.join(remoteDir, 'backups');
    const localPreBackup = BackupManager.createFileSafetyBackup(localDbPath, localBackupsDir, 'pre_sync_local');
    const remotePreBackup = BackupManager.createFileSafetyBackup(remoteDbPath, remoteBackupsDir, 'pre_sync_remote');

    const localLoaded = loadVaultDbBytes(localDbPath, options.localPassword || options.password || null, options.localKeyCtx || null);
    let remoteLoaded = null;
    try {
      remoteLoaded = loadVaultDbBytes(remoteDbPath, options.remotePassword || options.password || null, options.remoteKeyCtx || null);
    } catch (err) {
      wipeKey(localLoaded.keyCtx);
      throw err;
    }

    const SQL = await initSqlJs();
    const localDb = new SQL.Database(localLoaded.plainBuf);
    const remoteDb = new SQL.Database(remoteLoaded.plainBuf);

    const stats = {
      addedToLocal: 0,
      addedToRemote: 0,
      conflictsResolved: 0,
      conflictsSkipped: 0,
      conflictPolicy
    };

    try {
      localDb.exec('PRAGMA foreign_keys = ON');
      remoteDb.exec('PRAGMA foreign_keys = ON');

      localDb.exec('BEGIN IMMEDIATE TRANSACTION');
      remoteDb.exec('BEGIN IMMEDIATE TRANSACTION');

      const mergeDirection = (srcDb, dstDb, directionLabel) => {
        const keyFns = getRecordKeyFunctions();
        const dstDefaultUserId = getDefaultUserId(dstDb);

        const custIdMap = new Map();
        const billIdMap = new Map();
        const instantBillIdMap = new Map();
        const payIdMap = new Map();
        const girviIdMap = new Map();

        // 1. Customers
        const custCols = getTableColumns(dstDb, 'customers');
        const dstCustomers = new Map(queryAll(dstDb, 'SELECT * FROM customers').map(r => [keyFns.customers(r), r]));
        for (const sRow of queryAll(srcDb, 'SELECT * FROM customers')) {
          const k = keyFns.customers(sRow);
          if (!k) continue;
          if (!dstCustomers.has(k)) {
            const copy = { ...sRow, membership_level_id: null };
            const newId = insertRow(dstDb, 'customers', copy, custCols);
            custIdMap.set(sRow.id, newId);
            dstCustomers.set(k, { ...copy, id: newId });
            if (directionLabel === 'toLocal') stats.addedToLocal++; else stats.addedToRemote++;
          } else {
            const dRow = dstCustomers.get(k);
            custIdMap.set(sRow.id, dRow.id);
            const diff = compareRows(dRow, sRow, custCols, new Set(['membership_level_id']));
            if (diff.differingFields.length > 0 || diff.deleteConflict) {
              const action = resolveConflictAction('customers', k, conflictPolicy, conflictDecisions);
              if (action === 'keep_remote' && directionLabel === 'toLocal') {
                updateRowById(dstDb, 'customers', dRow.id, sRow, custCols, new Set(['membership_level_id']));
                stats.conflictsResolved++;
              } else if (action === 'keep_local' && directionLabel === 'toRemote') {
                updateRowById(dstDb, 'customers', dRow.id, sRow, custCols, new Set(['membership_level_id']));
                stats.conflictsResolved++;
              } else if (action === 'skip' && directionLabel === 'toLocal') {
                stats.conflictsSkipped++;
              }
            }
          }
        }

        // 2. Suppliers
        const supCols = getTableColumns(dstDb, 'suppliers');
        if (supCols.length > 0) {
          const dstSuppliers = new Map(queryAll(dstDb, 'SELECT * FROM suppliers').map(r => [keyFns.suppliers(r), r]));
          for (const sRow of queryAll(srcDb, 'SELECT * FROM suppliers')) {
            const k = keyFns.suppliers(sRow);
            if (!dstSuppliers.has(k)) {
              const newId = insertRow(dstDb, 'suppliers', sRow, supCols);
              dstSuppliers.set(k, { ...sRow, id: newId });
              if (directionLabel === 'toLocal') stats.addedToLocal++; else stats.addedToRemote++;
            }
          }
        }

        // 3. Products
        const prodCols = getTableColumns(dstDb, 'products');
        if (prodCols.length > 0) {
          const dstProducts = new Map(queryAll(dstDb, 'SELECT * FROM products').map(r => [keyFns.products(r), r]));
          for (const sRow of queryAll(srcDb, 'SELECT * FROM products')) {
            const k = keyFns.products(sRow);
            if (!dstProducts.has(k)) {
              const copy = { ...sRow, category_id: null, product_type_id: null, supplier_id: null };
              const newId = insertRow(dstDb, 'products', copy, prodCols);
              dstProducts.set(k, { ...copy, id: newId });
              if (directionLabel === 'toLocal') stats.addedToLocal++; else stats.addedToRemote++;
            }
          }
        }

        // 4. Bills
        const billCols = getTableColumns(dstDb, 'bills');
        const dstBills = new Map(queryAll(dstDb, 'SELECT * FROM bills').map(r => [keyFns.bills(r), r]));
        const srcBillInvoiceById = new Map(queryAll(srcDb, 'SELECT id, invoice_number FROM bills').map(r => [r.id, r.invoice_number]));
        if (billCols.length > 0 && dstDefaultUserId) {
          for (const sRow of queryAll(srcDb, 'SELECT * FROM bills')) {
            const k = keyFns.bills(sRow);
            if (!k) continue;
            if (!dstBills.has(k)) {
              const mappedCustId = custIdMap.get(sRow.customer_id);
              if (!mappedCustId) continue;
              const copy = { ...sRow, customer_id: mappedCustId, user_id: dstDefaultUserId };
              const newId = insertRow(dstDb, 'bills', copy, billCols);
              billIdMap.set(sRow.id, newId);
              dstBills.set(k, { ...copy, id: newId });
              if (directionLabel === 'toLocal') stats.addedToLocal++; else stats.addedToRemote++;
            } else {
              billIdMap.set(sRow.id, dstBills.get(k).id);
            }
          }
        }

        // 5. Bill items
        const biCols = getTableColumns(dstDb, 'bill_items');
        if (biCols.length > 0) {
          const dstBillInvById = new Map(queryAll(dstDb, 'SELECT id, invoice_number FROM bills').map(r => [r.id, r.invoice_number]));
          const dstItemKeys = new Set(
            queryAll(dstDb, 'SELECT * FROM bill_items').map(r => billItemKey(r, dstBillInvById.get(r.bill_id)))
          );
          for (const sRow of queryAll(srcDb, 'SELECT * FROM bill_items')) {
            const mappedBillId = billIdMap.get(sRow.bill_id);
            if (!mappedBillId) continue;
            const k = billItemKey(sRow, srcBillInvoiceById.get(sRow.bill_id));
            if (!dstItemKeys.has(k)) {
              const copy = { ...sRow, bill_id: mappedBillId, product_id: null, category_id: null };
              insertRow(dstDb, 'bill_items', copy, biCols);
              dstItemKeys.add(k);
              if (directionLabel === 'toLocal') stats.addedToLocal++; else stats.addedToRemote++;
            }
          }
        }

        // 6. Payments
        const payCols = getTableColumns(dstDb, 'payments');
        const srcCustCodeById = new Map(queryAll(srcDb, 'SELECT id, customer_id FROM customers').map(r => [r.id, r.customer_id]));
        const dstCustCodeById = new Map(queryAll(dstDb, 'SELECT id, customer_id FROM customers').map(r => [r.id, r.customer_id]));
        if (payCols.length > 0 && dstDefaultUserId) {
          const dstPayMap = new Map(
            queryAll(dstDb, 'SELECT * FROM payments').map(r => [paymentKey(r, dstCustCodeById.get(r.customer_id)), r])
          );
          for (const sRow of queryAll(srcDb, 'SELECT * FROM payments')) {
            const mappedCustId = custIdMap.get(sRow.customer_id);
            if (!mappedCustId) continue;
            const k = paymentKey(sRow, srcCustCodeById.get(sRow.customer_id));
            if (!dstPayMap.has(k)) {
              const copy = { ...sRow, customer_id: mappedCustId, user_id: dstDefaultUserId };
              const newId = insertRow(dstDb, 'payments', copy, payCols);
              payIdMap.set(sRow.id, newId);
              dstPayMap.set(k, { ...copy, id: newId });
              if (directionLabel === 'toLocal') stats.addedToLocal++; else stats.addedToRemote++;
            } else {
              payIdMap.set(sRow.id, dstPayMap.get(k).id);
            }
          }
        }

        // 7. Khata transactions
        const khataCols = getTableColumns(dstDb, 'khata_transactions');
        if (khataCols.length > 0) {
          const dstKhataKeys = new Set(
            queryAll(dstDb, 'SELECT * FROM khata_transactions').map(r => khataKey(r, dstCustCodeById.get(r.customer_id)))
          );
          for (const sRow of queryAll(srcDb, 'SELECT * FROM khata_transactions')) {
            const mappedCustId = custIdMap.get(sRow.customer_id);
            if (!mappedCustId) continue;
            const k = khataKey(sRow, srcCustCodeById.get(sRow.customer_id));
            if (!dstKhataKeys.has(k)) {
              const copy = {
                ...sRow,
                customer_id: mappedCustId,
                bill_id: sRow.bill_id ? (billIdMap.get(sRow.bill_id) || null) : null,
                payment_id: sRow.payment_id ? (payIdMap.get(sRow.payment_id) || null) : null,
                user_id: dstDefaultUserId
              };
              insertRow(dstDb, 'khata_transactions', copy, khataCols);
              dstKhataKeys.add(k);
              if (directionLabel === 'toLocal') stats.addedToLocal++; else stats.addedToRemote++;
            }
          }
        }

        // 8. Girvi loans
        const girviCols = getTableColumns(dstDb, 'girvi_loans');
        if (girviCols.length > 0) {
          const dstGirvi = new Map(queryAll(dstDb, 'SELECT * FROM girvi_loans').map(r => [keyFns.girvi_loans(r), r]));
          for (const sRow of queryAll(srcDb, 'SELECT * FROM girvi_loans')) {
            const k = keyFns.girvi_loans(sRow);
            if (!k) continue;
            if (!dstGirvi.has(k)) {
              const copy = {
                ...sRow,
                customer_id: sRow.customer_id ? (custIdMap.get(sRow.customer_id) || null) : null
              };
              const newId = insertRow(dstDb, 'girvi_loans', copy, girviCols);
              girviIdMap.set(sRow.id, newId);
              dstGirvi.set(k, { ...copy, id: newId });
              if (directionLabel === 'toLocal') stats.addedToLocal++; else stats.addedToRemote++;
            } else {
              const dRow = dstGirvi.get(k);
              girviIdMap.set(sRow.id, dRow.id);
              const diff = compareRows(dRow, sRow, girviCols, new Set(['customer_id']));
              if (diff.differingFields.length > 0 || diff.deleteConflict) {
                const action = resolveConflictAction('girvi_loans', k, conflictPolicy, conflictDecisions);
                if (action === 'keep_remote' && directionLabel === 'toLocal') {
                  updateRowById(dstDb, 'girvi_loans', dRow.id, sRow, girviCols, new Set(['customer_id']));
                  stats.conflictsResolved++;
                } else if (action === 'keep_local' && directionLabel === 'toRemote') {
                  updateRowById(dstDb, 'girvi_loans', dRow.id, sRow, girviCols, new Set(['customer_id']));
                  stats.conflictsResolved++;
                }
              }
            }
          }
        }

        // 9. Girvi transactions
        const gtCols = getTableColumns(dstDb, 'girvi_transactions');
        if (gtCols.length > 0) {
          const dstGtKeys = new Set(
            queryAll(dstDb, 'SELECT uuid FROM girvi_transactions').map(r => (r.uuid ? `uuid:${normStr(r.uuid)}` : null)).filter(Boolean)
          );
          for (const sRow of queryAll(srcDb, 'SELECT * FROM girvi_transactions')) {
            const k = keyFns.girvi_transactions(sRow);
            const mappedLoanId = girviIdMap.get(sRow.girvi_loan_id);
            if (!k || !mappedLoanId || dstGtKeys.has(k)) continue;
            const copy = {
              ...sRow,
              girvi_loan_id: mappedLoanId,
              user_id: dstDefaultUserId
            };
            insertRow(dstDb, 'girvi_transactions', copy, gtCols);
            dstGtKeys.add(k);
            if (directionLabel === 'toLocal') stats.addedToLocal++; else stats.addedToRemote++;
          }
        }

        // 10. Instant bills (isolated from customers/khata; matched by invoice_number)
        const srcInstCols = getTableColumns(srcDb, 'instant_bills');
        const dstInstCols = getTableColumns(dstDb, 'instant_bills');
        const resolvedInstantBillSrcIds = new Set();
        const skippedInstantBillSrcIds = new Set();
        if (srcInstCols.length > 0 && dstInstCols.length > 0) {
          const dstInstBills = new Map(queryAll(dstDb, 'SELECT * FROM instant_bills').map(r => [keyFns.instant_bills(r), r]));
          const instFkCols = new Set(['user_id']);
          for (const sRow of queryAll(srcDb, 'SELECT * FROM instant_bills')) {
            const k = keyFns.instant_bills(sRow);
            if (!k) continue;
            if (!dstInstBills.has(k)) {
              const copy = { ...sRow, user_id: dstDefaultUserId };
              const newId = insertRow(dstDb, 'instant_bills', copy, dstInstCols);
              instantBillIdMap.set(sRow.id, newId);
              dstInstBills.set(k, { ...copy, id: newId });
              if (directionLabel === 'toLocal') stats.addedToLocal++; else stats.addedToRemote++;
            } else {
              const dRow = dstInstBills.get(k);
              instantBillIdMap.set(sRow.id, dRow.id);
              const diff = compareRows(dRow, sRow, dstInstCols, instFkCols);
              if (diff.differingFields.length > 0 || diff.deleteConflict) {
                const action = resolveConflictAction('instant_bills', k, conflictPolicy, conflictDecisions);
                if (action === 'keep_remote' && directionLabel === 'toLocal') {
                  updateRowById(dstDb, 'instant_bills', dRow.id, sRow, dstInstCols, instFkCols);
                  resolvedInstantBillSrcIds.add(sRow.id);
                  stats.conflictsResolved++;
                } else if (action === 'keep_local' && directionLabel === 'toRemote') {
                  updateRowById(dstDb, 'instant_bills', dRow.id, sRow, dstInstCols, instFkCols);
                  resolvedInstantBillSrcIds.add(sRow.id);
                  stats.conflictsResolved++;
                } else {
                  skippedInstantBillSrcIds.add(sRow.id);
                  if (action === 'skip' && directionLabel === 'toLocal') {
                    stats.conflictsSkipped++;
                  }
                }
              }
            }
          }
        }

        // 11. Instant bill items (remapped to target instant_bill_id; keeps items consistent with winning bill on conflict)
        const srcInstItemCols = getTableColumns(srcDb, 'instant_bill_items');
        const dstInstItemCols = getTableColumns(dstDb, 'instant_bill_items');
        if (srcInstItemCols.length > 0 && dstInstItemCols.length > 0 && dstInstCols.length > 0) {
          const srcInstInvById = new Map(queryAll(srcDb, 'SELECT id, invoice_number FROM instant_bills').map(r => [r.id, r.invoice_number]));
          const dstInstInvById = new Map(queryAll(dstDb, 'SELECT id, invoice_number FROM instant_bills').map(r => [r.id, r.invoice_number]));

          // Replace items for conflict-resolved instant bills so line items match the winning header
          for (const srcBillId of resolvedInstantBillSrcIds) {
            const dstBillId = instantBillIdMap.get(srcBillId);
            if (!dstBillId) continue;
            const delStmt = dstDb.prepare('DELETE FROM instant_bill_items WHERE instant_bill_id = ?');
            delStmt.bind([dstBillId]);
            delStmt.step();
            delStmt.free();
          }

          const dstInstItemKeys = new Set(
            queryAll(dstDb, 'SELECT * FROM instant_bill_items').map(r => instantBillItemKey(r, dstInstInvById.get(r.instant_bill_id)))
          );
          for (const sRow of queryAll(srcDb, 'SELECT * FROM instant_bill_items')) {
            const mappedBillId = instantBillIdMap.get(sRow.instant_bill_id);
            if (!mappedBillId) continue;
            if (skippedInstantBillSrcIds.has(sRow.instant_bill_id)) continue;
            const k = instantBillItemKey(sRow, srcInstInvById.get(sRow.instant_bill_id));
            if (resolvedInstantBillSrcIds.has(sRow.instant_bill_id) || !dstInstItemKeys.has(k)) {
              const copy = { ...sRow, instant_bill_id: mappedBillId, product_id: null, category_id: null };
              insertRow(dstDb, 'instant_bill_items', copy, dstInstItemCols);
              dstInstItemKeys.add(k);
              if (!resolvedInstantBillSrcIds.has(sRow.instant_bill_id)) {
                if (directionLabel === 'toLocal') stats.addedToLocal++; else stats.addedToRemote++;
              }
            }
          }
        }
      };

      // Two-way idempotent merge: Remote -> Local, then Local -> Remote
      mergeDirection(remoteDb, localDb, 'toLocal');
      mergeDirection(localDb, remoteDb, 'toRemote');

      localDb.exec('COMMIT');
      remoteDb.exec('COMMIT');

      // Re-verify integrity on both merged databases before writing a single byte to disk
      const localAfter = checkRawIntegrity(localDb);
      const remoteAfter = checkRawIntegrity(remoteDb);
      if (!localAfter.ok) {
        throw new Error(`Post-sync source integrity check failed: ${localAfter.integrityCheck}`);
      }
      if (!remoteAfter.ok) {
        throw new Error(`Post-sync target integrity check failed: ${remoteAfter.integrityCheck}`);
      }

      const localPlainBuf = Buffer.from(localDb.export());
      const remotePlainBuf = Buffer.from(remoteDb.export());

      const localOutBuf = localLoaded.encrypted ? encryptBuffer(localPlainBuf, localLoaded.keyCtx) : localPlainBuf;
      const remoteOutBuf = remoteLoaded.encrypted ? encryptBuffer(remotePlainBuf, remoteLoaded.keyCtx) : remotePlainBuf;

      const localWrite = atomicWriteBufferSync(localDbPath, localOutBuf, {
        backupPath: `${localDbPath}.bak`,
        verifyBuffer: localLoaded.encrypted ? isEncryptedBuffer : isValidSqliteBuffer,
        verifyFile: localLoaded.encrypted ? isEncryptedFile : isValidSqliteHeader,
        shouldBackup: isValidVaultPayloadFile
      });
      const remoteWrite = atomicWriteBufferSync(remoteDbPath, remoteOutBuf, {
        backupPath: `${remoteDbPath}.bak`,
        verifyBuffer: remoteLoaded.encrypted ? isEncryptedBuffer : isValidSqliteBuffer,
        verifyFile: remoteLoaded.encrypted ? isEncryptedFile : isValidSqliteHeader,
        shouldBackup: isValidVaultPayloadFile
      });

      const syncRecord = {
        syncId: 'sync_' + crypto.randomBytes(6).toString('hex'),
        timestamp: new Date().toISOString(),
        conflictPolicy,
        stats,
        localEncrypted: localLoaded.encrypted,
        remoteEncrypted: remoteLoaded.encrypted,
        localSha256: localWrite.sha256,
        remoteSha256: remoteWrite.sha256,
        localPreBackup: localPreBackup ? localPreBackup.path : null,
        remotePreBackup: remotePreBackup ? remotePreBackup.path : null
      };

      this._appendSyncHistory(localDir, syncRecord);
      this._appendSyncHistory(remoteDir, syncRecord);

      logger.info(`[VaultSync] Two-way sync complete (+${stats.addedToLocal} local, +${stats.addedToRemote} remote, ${stats.conflictsSkipped} conflicts skipped)`);
      return { success: true, ...syncRecord };
    } catch (err) {
      try { localDb.exec('ROLLBACK'); } catch (_) {}
      try { remoteDb.exec('ROLLBACK'); } catch (_) {}
      logger.error(`[VaultSync] Sync failed and rolled back safely: ${err.message}`);
      throw err;
    } finally {
      try { localDb.close(); } catch (_) {}
      try { remoteDb.close(); } catch (_) {}
      wipeKey(localLoaded.keyCtx);
      wipeKey(remoteLoaded.keyCtx);
    }
  }

  _appendSyncHistory(vaultDir, record) {
    try {
      const histPath = path.join(vaultDir, SYNC_HISTORY_FILE);
      let hist = [];
      if (fs.existsSync(histPath)) {
        try { hist = JSON.parse(fs.readFileSync(histPath, 'utf8')); } catch (_) {}
        if (!Array.isArray(hist)) hist = [];
      }
      hist.push(record);
      if (hist.length > 50) hist = hist.slice(-50);
      atomicWriteJsonSync(histPath, hist, { minFreeBytes: 64 * 1024 });
    } catch (err) {
      logger.warn(`[VaultSync] Could not append sync history: ${err.message}`);
    }
  }

  getSyncHistory(vaultDir) {
    try {
      const histPath = path.join(vaultDir, SYNC_HISTORY_FILE);
      if (fs.existsSync(histPath)) {
        const hist = JSON.parse(fs.readFileSync(histPath, 'utf8'));
        return Array.isArray(hist) ? hist : [];
      }
    } catch (_) {}
    return [];
  }
}

module.exports = new VaultSyncService();
