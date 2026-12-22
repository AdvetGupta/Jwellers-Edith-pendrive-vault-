const initSqlJs = require('sql.js');
const fs = require('fs');
const path = require('path');
const {
  isValidSqliteBuffer,
  isValidSqliteHeader,
  atomicWriteBufferSync,
  atomicWriteBufferAsync,
  sha256Buffer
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

let SQL = null;

const CRITICAL_TABLE_WRITE_RE = /^\s*(INSERT|UPDATE|DELETE|REPLACE)\s+(OR\s+\w+\s+)?(INTO\s+)?(bills|bill_items|customers|girvi_loans|girvi_transactions|khata_transactions|payments|payment_allocations|products|suppliers|users|shop_settings)\b/i;

class Statement {
  constructor(db, sqlText) {
    this.db = db;
    this.sqlText = sqlText;
  }

  _makeStmt() {
    // Always create a fresh statement to avoid state pollution from reuse
    return this.db._raw.prepare(this.sqlText);
  }

  _resolveParams(params) {
    if (params === undefined || params === null) return [];
    if (Array.isArray(params)) return params.map(p => (p === undefined ? null : p));
    return [params === undefined ? null : params];
  }

  run(...params) {
    const stmt = this._makeStmt();
    const resolved = this._resolveParams(params);
    try {
      if (resolved.length > 0) {
        stmt.bind(resolved);
      }
      stmt.step();
      const changes = this.db._raw.getRowsModified();
      stmt.free();

      // Immediately cache last_insert_rowid before any export serialization resets it
      try {
        const idStmt = this.db._raw.prepare('SELECT last_insert_rowid() as id');
        if (idStmt.step()) {
          this.db._cachedLastInsertRowid = idStmt.getAsObject().id;
        }
        idStmt.free();
      } catch (_) {}

      this.db._revision++;

      // Synchronous immediate disk flush for critical business tables when not inside open transaction
      if (!this.db.inTransaction && CRITICAL_TABLE_WRITE_RE.test(this.sqlText)) {
        this.db.flushSync();
      } else if (!this.db.inTransaction) {
        this.db._scheduleSave();
      }
      return { changes };
    } catch (err) {
      try { stmt.free(); } catch (_) {}
      throw err;
    }
  }

  get(...params) {
    const stmt = this._makeStmt();
    const resolved = this._resolveParams(params);
    try {
      if (resolved.length > 0) {
        stmt.bind(resolved);
      }
      let row;
      if (stmt.step()) {
        row = stmt.getAsObject();
      }
      stmt.free();
      return row;
    } catch (err) {
      try { stmt.free(); } catch (_) {}
      throw err;
    }
  }

  all(...params) {
    const stmt = this._makeStmt();
    const resolved = this._resolveParams(params);
    const rows = [];
    try {
      if (resolved.length > 0) {
        stmt.bind(resolved);
      }
      while (stmt.step()) {
        rows.push(stmt.getAsObject());
      }
      stmt.free();
      return rows;
    } catch (err) {
      try { stmt.free(); } catch (_) {}
      throw err;
    }
  }

  free() {
    // No-op since we no longer cache the stmt
  }
}

class Database {
  constructor(dbPath, options = {}) {
    this.dbPath = dbPath;
    this._raw = null;
    this._saveScheduled = false;
    this._saveTimer = null;
    this._saveInFlight = false;
    this._savePending = false;
    this._revision = 0;
    this._savedRevision = 0;
    this.inTransaction = false;
    this.lastSaveError = null;
    this.lastSavedAt = null;
    this.lastSavedHash = null;
    this.lastSaveBytes = 0;
    this.isEncrypted = false;
    this._encryptionKeyCtx = options.encryptionKeyCtx || null;
    this._encryptionPassword = options.encryptionPassword || null;
    this._onSaveError = typeof options.onSaveError === 'function' ? options.onSaveError : null;
  }

  async init() {
    if (!SQL) {
      SQL = await initSqlJs();
    }

    if (this.dbPath && this.dbPath !== ':memory:' && fs.existsSync(this.dbPath)) {
      const bakPath = `${this.dbPath}.bak`;
      const hasBackup = fs.existsSync(bakPath) && isValidVaultPayloadFile(bakPath);
      const fileBuf = fs.readFileSync(this.dbPath);

      let sqliteBuf = fileBuf;

      if (isEncryptedBuffer(fileBuf)) {
        let keyCtx = this._encryptionKeyCtx;
        if (!keyCtx && this._encryptionPassword) {
          const salt = readEncryptionSalt(fileBuf);
          keyCtx = createKeyContext(this._encryptionPassword, salt);
        }
        this._encryptionPassword = null; // never retain raw password string in RAM

        if (!keyCtx) {
          const err = new Error('Storage database is encrypted. Password required to unlock.');
          err.code = 'VAULT_ENCRYPTED';
          err.hasBackup = hasBackup;
          err.backupPath = hasBackup ? bakPath : null;
          throw err;
        }

        try {
          sqliteBuf = decryptBuffer(fileBuf, keyCtx);
        } catch (decErr) {
          wipeKey(keyCtx);
          decErr.hasBackup = hasBackup;
          decErr.backupPath = hasBackup ? bakPath : null;
          throw decErr;
        }

        if (!isValidSqliteBuffer(sqliteBuf)) {
          wipeKey(keyCtx);
          const err = new Error('Decrypted payload is not a valid SQLite database.');
          err.code = 'DB_CORRUPTED';
          err.hasBackup = hasBackup;
          err.backupPath = hasBackup ? bakPath : null;
          throw err;
        }

        this._encryptionKeyCtx = keyCtx;
        this.isEncrypted = true;
      } else {
        if (!isValidSqliteHeader(this.dbPath)) {
          const err = new Error(
            `Database file is corrupted or incomplete: ${this.dbPath}` +
            (hasBackup ? ' (a valid .bak recovery copy is available).' : '.')
          );
          err.code = 'DB_CORRUPTED';
          err.hasBackup = hasBackup;
          err.backupPath = hasBackup ? bakPath : null;
          throw err;
        }
        // If caller explicitly supplied encryptionPassword for a brand-new conversion
        if (this._encryptionPassword) {
          this._encryptionKeyCtx = createKeyContext(this._encryptionPassword);
          this._encryptionPassword = null;
          this.isEncrypted = true;
        } else if (this._encryptionKeyCtx) {
          this.isEncrypted = true;
        }
      }

      try {
        this._raw = new SQL.Database(sqliteBuf);
        const qc = this._runSingleValue('PRAGMA quick_check');
        if (qc !== 'ok') {
          throw new Error(`PRAGMA quick_check returned: ${qc}`);
        }
      } catch (openErr) {
        try { if (this._raw) this._raw.close(); } catch (_) {}
        this._raw = null;
        if (this._encryptionKeyCtx) {
          wipeKey(this._encryptionKeyCtx);
          this._encryptionKeyCtx = null;
          this.isEncrypted = false;
        }
        const err = new Error(
          `Database integrity check failed on open (${this.dbPath}): ${openErr.message}` +
          (hasBackup ? ' (a valid .bak recovery copy is available).' : '.')
        );
        err.code = 'DB_CORRUPTED';
        err.hasBackup = hasBackup;
        err.backupPath = hasBackup ? bakPath : null;
        throw err;
      }
      this.lastSavedHash = sha256Buffer(fileBuf);
      this.lastSaveBytes = fileBuf.length;
    } else {
      if (this._encryptionPassword && !this._encryptionKeyCtx) {
        this._encryptionKeyCtx = createKeyContext(this._encryptionPassword);
        this._encryptionPassword = null;
        this.isEncrypted = true;
      } else if (this._encryptionKeyCtx) {
        this.isEncrypted = true;
      }
      this._raw = new SQL.Database();
    }

    // Use exec() (multi-statement capable) for pragmas
    this._raw.exec('PRAGMA foreign_keys = ON');
    this._raw.exec('PRAGMA busy_timeout = 5000');

    return this;
  }

  /**
   * Enables AES-256-GCM encryption on an open database and rewrites it atomically.
   * Performs round-trip decrypt check before replacing the file on disk.
   */
  enableEncryption(password) {
    if (!this._raw) throw new Error('Database is not open.');
    if (!password || typeof password !== 'string' || password.length < 6) {
      throw new Error('Encryption password must be at least 6 characters.');
    }

    const prevCtx = this._encryptionKeyCtx;
    const prevFlag = this.isEncrypted;
    const nextCtx = createKeyContext(password);

    // Verify round-trip encrypt/decrypt in memory first
    const samplePlain = this._exportBuffer();
    const testEnc = encryptBuffer(samplePlain, nextCtx);
    const testDec = decryptBuffer(testEnc, nextCtx);
    if (!isValidSqliteBuffer(testDec) || sha256Buffer(testDec) !== sha256Buffer(samplePlain)) {
      wipeKey(nextCtx);
      throw new Error('Encryption verification failed before writing to disk.');
    }

    this._encryptionKeyCtx = nextCtx;
    this.isEncrypted = true;

    try {
      this._saveToFile({ strict: true });
      if (prevCtx) wipeKey(prevCtx);
      return { encrypted: true, sha256: this.lastSavedHash };
    } catch (err) {
      // Roll back key state on write failure so in-memory state stays consistent
      wipeKey(nextCtx);
      this._encryptionKeyCtx = prevCtx;
      this.isEncrypted = prevFlag;
      throw err;
    }
  }

  _runSingleValue(sql) {
    const stmt = this._raw.prepare(sql);
    let val = null;
    try {
      if (stmt.step()) {
        const obj = stmt.getAsObject();
        const keys = Object.keys(obj);
        if (keys.length > 0) val = obj[keys[0]];
      }
    } finally {
      stmt.free();
    }
    return val;
  }

  prepare(sqlText) {
    return new Statement(this, sqlText);
  }

  exec(sql) {
    const trimmed = String(sql || '').trim();
    if (/^(BEGIN|SAVEPOINT)\b/i.test(trimmed)) {
      this.inTransaction = true;
    }

    // Avoid WAL sidecar files on removable USB drives in sql.js single-file mode
    if (/^PRAGMA\s+journal_mode\s*=\s*WAL\b/i.test(trimmed)) {
      return;
    }

    this._raw.exec(sql);
    if (!/^(PRAGMA|SELECT)\b/i.test(trimmed)) {
      this._revision++;
    }

    if (/^(COMMIT|RELEASE)\b/i.test(trimmed) || /^ROLLBACK(\s*;|\s*$)/i.test(trimmed)) {
      this.inTransaction = false;
      this.flushSync();
    } else if (!this.inTransaction && !/^(PRAGMA|SELECT)\b/i.test(trimmed)) {
      this._scheduleSave();
    }
  }

  pragma(key, value) {
    if (String(key).toLowerCase() === 'journal_mode' && String(value).toUpperCase() === 'WAL') {
      return;
    }
    if (value !== undefined) {
      this._raw.exec(`PRAGMA ${key} = ${value}`);
    } else if (typeof key === 'string' && key.includes('=')) {
      const eqIdx = key.indexOf('=');
      const k = key.substring(0, eqIdx).trim();
      const v = key.substring(eqIdx + 1).trim();
      if (k.toLowerCase() === 'journal_mode' && v.toUpperCase() === 'WAL') {
        return;
      }
      this._raw.exec(`PRAGMA ${k} = ${v}`);
    } else {
      const stmt = this._raw.prepare(`PRAGMA ${key}`);
      const results = [];
      while (stmt.step()) {
        results.push(stmt.getAsObject());
      }
      stmt.free();
      return results;
    }
  }

  /**
   * Runs full SQLite integrity check, foreign key check, and table row counts.
   */
  checkIntegrity() {
    if (!this._raw) {
      return { ok: false, integrityCheck: 'closed', foreignKeyErrors: [], tableCounts: {} };
    }

    let integrityCheck = 'unknown';
    let integrityRows = [];
    try {
      const stmt = this._raw.prepare('PRAGMA integrity_check');
      while (stmt.step()) {
        const obj = stmt.getAsObject();
        const k = Object.keys(obj)[0];
        if (k) integrityRows.push(obj[k]);
      }
      stmt.free();
      integrityCheck = integrityRows.length === 1 && integrityRows[0] === 'ok'
        ? 'ok'
        : integrityRows.join('; ');
    } catch (err) {
      integrityCheck = 'error: ' + err.message;
    }

    const foreignKeyErrors = [];
    try {
      const stmt = this._raw.prepare('PRAGMA foreign_key_check');
      while (stmt.step()) {
        foreignKeyErrors.push(stmt.getAsObject());
      }
      stmt.free();
    } catch (_) {}

    const tableCounts = {};
    const trackedTables = [
      'users', 'customers', 'suppliers', 'products',
      'bills', 'bill_items', 'payments', 'khata_transactions',
      'girvi_loans', 'girvi_transactions', 'backup_history'
    ];
    for (const tbl of trackedTables) {
      try {
        tableCounts[tbl] = Number(this._runSingleValue(`SELECT COUNT(*) as c FROM ${tbl}`)) || 0;
      } catch (_) {}
    }

    return {
      ok: integrityCheck === 'ok' && foreignKeyErrors.length === 0,
      integrityCheck,
      foreignKeyErrors,
      tableCounts,
      lastSaveError: this.lastSaveError,
      lastSavedAt: this.lastSavedAt,
      lastSavedHash: this.lastSavedHash
    };
  }

  _scheduleSave() {
    if (!this.dbPath || this.dbPath === ':memory:') return;
    if (this._saveScheduled) return;
    this._saveScheduled = true;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this._saveScheduled = false;
      this._saveToFileAsync();
    }, 250);
  }

  _clearPendingTimer() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    this._saveScheduled = false;
  }

  _exportBuffer() {
    const data = Buffer.from(this._raw.export());
    // sql.js export() resets connection PRAGMAs (foreign_keys drops from 1 to 0!)
    try { this._raw.exec('PRAGMA foreign_keys = ON'); } catch (_) {}
    try { this._raw.exec('PRAGMA busy_timeout = 5000'); } catch (_) {}
    return data;
  }

  _serializeForDisk() {
    const plain = this._exportBuffer();
    if (this._encryptionKeyCtx) {
      return encryptBuffer(plain, this._encryptionKeyCtx);
    }
    return plain;
  }

  _diskWriteValidators() {
    if (this._encryptionKeyCtx) {
      return {
        verifyBuffer: isEncryptedBuffer,
        verifyFile: isEncryptedFile,
        shouldBackup: isValidVaultPayloadFile
      };
    }
    return {
      verifyBuffer: isValidSqliteBuffer,
      verifyFile: isValidSqliteHeader,
      shouldBackup: isValidVaultPayloadFile
    };
  }

  async _saveToFileAsync() {
    if (!this.dbPath || !this._raw || this.dbPath === ':memory:') return;
    if (this.inTransaction) return;

    if (this._saveInFlight) {
      this._savePending = true;
      return;
    }

    const revAtStart = this._revision;
    if (revAtStart === this._savedRevision && this.lastSavedAt) {
      return;
    }

    this._saveInFlight = true;
    try {
      const data = this._serializeForDisk();
      const validators = this._diskWriteValidators();
      const res = await atomicWriteBufferAsync(this.dbPath, data, {
        backupPath: `${this.dbPath}.bak`,
        ...validators
      });

      this._savedRevision = Math.max(this._savedRevision, revAtStart);
      this.lastSaveError = null;
      this.lastSavedAt = new Date().toISOString();
      this.lastSavedHash = res.sha256;
      this.lastSaveBytes = res.size;
    } catch (err) {
      this.lastSaveError = {
        message: err.message,
        code: err.code || 'WRITE_ERROR',
        timestamp: new Date().toISOString()
      };
      console.error('[sqlite_shim] Async background save error:', err.message);
      if (this._onSaveError) {
        try { this._onSaveError(err); } catch (_) {}
      }
    } finally {
      this._saveInFlight = false;
      if (this._savePending && this._raw && !this.inTransaction) {
        this._savePending = false;
        this._saveToFileAsync();
      }
    }
  }

  close() {
    this._clearPendingTimer();
    if (this._raw) {
      if (this.dbPath && this.dbPath !== ':memory:') {
        this._saveToFile();
      }
      this._raw.close();
      this._raw = null;
    }
    if (this._encryptionKeyCtx) {
      wipeKey(this._encryptionKeyCtx);
      this._encryptionKeyCtx = null;
      this.isEncrypted = false;
    }
    this._encryptionPassword = null;
  }

  backup(destinationPath, options = {}) {
    if (!this._raw) {
      throw new Error('Cannot backup a closed database.');
    }
    if (this.dbPath && this.dbPath !== ':memory:') {
      this._saveToFile({ strict: true });
    }
    if (destinationPath && destinationPath !== this.dbPath) {
      const data = this._serializeForDisk();
      const validators = this._diskWriteValidators();
      return atomicWriteBufferSync(destinationPath, data, {
        verifyBuffer: validators.verifyBuffer,
        verifyFile: validators.verifyFile,
        minFreeBytes: options.minFreeBytes
      });
    }
    return null;
  }

  flushSync(options = {}) {
    if (this.inTransaction) return;
    this._clearPendingTimer();
    this._saveToFile(options);
  }

  _saveToFile(options = {}) {
    if (!this.dbPath || !this._raw || this.dbPath === ':memory:') return;
    const revAtStart = this._revision;
    try {
      const data = this._serializeForDisk();
      const validators = this._diskWriteValidators();
      const res = atomicWriteBufferSync(this.dbPath, data, {
        backupPath: `${this.dbPath}.bak`,
        ...validators
      });

      this._savedRevision = Math.max(this._savedRevision, revAtStart);
      this.lastSaveError = null;
      this.lastSavedAt = new Date().toISOString();
      this.lastSavedHash = res.sha256;
      this.lastSaveBytes = res.size;
      return res;
    } catch (err) {
      this.lastSaveError = {
        message: err.message,
        code: err.code || 'WRITE_ERROR',
        timestamp: new Date().toISOString()
      };
      console.error('[sqlite_shim] Failed to save database to disk:', err.message);
      if (this._onSaveError) {
        try { this._onSaveError(err); } catch (_) {}
      }
      if (options.strict) {
        throw err;
      }
    }
  }

  get lastInsertRowid() {
    if (this._cachedLastInsertRowid !== undefined && this._cachedLastInsertRowid !== 0) {
      return this._cachedLastInsertRowid;
    }
    if (!this._raw) return 0;
    try {
      const stmt = this._raw.prepare('SELECT last_insert_rowid() as id');
      let id = 0;
      if (stmt.step()) {
        id = stmt.getAsObject().id;
      }
      stmt.free();
      return id;
    } catch (_) {
      return 0;
    }
  }
}

module.exports = { Database };
