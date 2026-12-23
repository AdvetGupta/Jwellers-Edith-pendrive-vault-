const BACKUP_SCREEN = {
  _backups: [],
  _selectedBackup: null,

  render() {
    return `
      <div class="backup-page">
        <!-- Primary Storage & Mirror Drive Section -->
        <div class="card" style="margin-bottom:24px;border:1px solid var(--border);background:var(--bg-card);padding:20px;">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;flex-wrap:wrap;gap:10px;">
            <div>
              <h3 style="font-size:17px;font-weight:700;margin-bottom:4px;display:flex;align-items:center;gap:8px;">
                <span id="storage-status-dot" style="display:inline-block;width:10px;height:10px;border-radius:50%;background:#27ae60;"></span>
                Primary Storage Drive & Mirror Copy
              </h3>
              <p style="font-size:12px;color:var(--text-secondary);margin:0;">
                Active working database drive and 1-click duplicate copy for secondary USB drives.
              </p>
            </div>
            <button class="btn btn-sm btn-outline" id="btn-refresh-storage-drives" style="font-weight:600;">
              🔄 Refresh Drives
            </button>
          </div>

          <div style="display:grid;grid-template-columns:repeat(auto-fit, minmax(170px, 1fr));gap:12px;margin-bottom:16px;">
            <div style="background:var(--bg-secondary);padding:12px 14px;border-radius:8px;">
              <div style="font-size:11px;color:var(--text-secondary);font-weight:600;text-transform:uppercase;">Active Storage Drive</div>
              <div id="storage-active-drive" style="font-size:16px;font-weight:700;color:var(--primary);margin-top:3px;">--</div>
            </div>
            <div style="background:var(--bg-secondary);padding:12px 14px;border-radius:8px;">
              <div style="font-size:11px;color:var(--text-secondary);font-weight:600;text-transform:uppercase;">Database Size / Free</div>
              <div id="storage-db-size" style="font-size:14px;font-weight:700;color:var(--text);margin-top:4px;">--</div>
            </div>
            <div style="background:var(--bg-secondary);padding:12px 14px;border-radius:8px;">
              <div style="font-size:11px;color:var(--text-secondary);font-weight:600;text-transform:uppercase;">Status / Integrity</div>
              <div id="storage-status-label" style="font-size:13px;font-weight:700;color:#27ae60;margin-top:4px;">--</div>
            </div>
            <div style="background:var(--bg-secondary);padding:12px 14px;border-radius:8px;">
              <div style="font-size:11px;color:var(--text-secondary);font-weight:600;text-transform:uppercase;">Last Sync / Backup</div>
              <div id="storage-last-ops" style="font-size:12px;font-weight:600;color:var(--text);margin-top:4px;">--</div>
            </div>
          </div>

          <div id="storage-alert-banner" style="display:none;margin-bottom:14px;padding:10px 14px;border-radius:8px;font-size:13px;"></div>

          <!-- Setup / Register Primary Drive (shown when no drive is connected) -->
          <div id="storage-register-panel" style="display:none;gap:10px;align-items:center;flex-wrap:wrap;padding:12px 14px;background:var(--bg-secondary);border-radius:8px;margin-bottom:12px;border:1px solid var(--border);">
            <span style="font-size:13px;font-weight:600;color:var(--text);">Register Primary Storage Drive:</span>
            <select id="select-register-primary-drive" style="min-width:220px;background:var(--bg-card);color:var(--text);border:1px solid var(--border);border-radius:6px;padding:6px 10px;font-size:13px;">
              <option value="">Choose Removable Drive...</option>
            </select>
            <button class="btn btn-sm btn-primary" id="btn-register-primary-drive" style="font-weight:700;">
              Initialize Drive
            </button>
          </div>

          <!-- 1-Click Mirror Copy & Two-Way Sync (shown when a drive is connected) -->
          <div id="storage-mirror-panel" style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;padding:12px 14px;background:var(--bg-secondary);border-radius:8px;margin-bottom:10px;">
            <span style="font-size:13px;font-weight:600;color:var(--text);">2nd Drive:</span>
            <select id="select-mirror-target-drive" style="min-width:220px;background:var(--bg-card);color:var(--text);border:1px solid var(--border);border-radius:6px;padding:6px 10px;font-size:13px;">
              <option value="">Choose Target Drive...</option>
            </select>
            <button class="btn btn-sm btn-primary" id="btn-mirror-clone" style="font-weight:700;">
              💾 Mirror Copy
            </button>
            <button class="btn btn-sm btn-outline" id="btn-sync-preview" style="font-weight:700;">
              🔄 Preview 2-Way Sync
            </button>
            <button class="btn btn-sm btn-outline" id="btn-vault-integrity" style="font-weight:600;">
              🔍 Verify Integrity
            </button>
            <input type="password" id="sync-remote-password" placeholder="2nd drive password (if encrypted)" style="min-width:190px;background:var(--bg-card);color:var(--text);border:1px solid var(--border);border-radius:6px;padding:5px 8px;font-size:12px;">
          </div>
          <div id="storage-sync-result" style="display:none;margin-top:10px;padding:12px 14px;background:var(--bg-secondary);border:1px solid var(--border);border-radius:8px;font-size:13px;"></div>
        </div>

        <!-- Dedicated Clean Card: Import Old Local Database (.db) -->
        <div class="card" style="margin-bottom:24px;border:1px solid var(--border);background:var(--bg-card);padding:20px;">
          <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:16px;flex-wrap:wrap;gap:10px;">
            <div>
              <h3 style="font-size:16px;font-weight:700;margin:0 0 4px;">📥 Import Old Data (.db)</h3>
              <p style="font-size:12px;color:var(--text-secondary);margin:0;">
                Safely migrate your previous Jwellers Edith database to schema v8 with automatic safety backups before writing.
              </p>
            </div>
            <button class="btn btn-sm btn-outline" id="btn-detect-legacy" style="font-weight:600;">🔍 Auto-Scan PC</button>
          </div>

          <div style="display:grid;grid-template-columns:1fr;gap:14px;">
            <div>
              <label for="legacy-db-path" style="display:block;font-size:11px;font-weight:700;color:var(--text-secondary);text-transform:uppercase;margin-bottom:6px;">1. Old Database File</label>
              <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
                <input type="text" id="legacy-db-path" class="form-control" placeholder="Choose your old jwellers_edith.db file..." style="flex:1;min-width:240px;font-size:13px;padding:8px 12px;">
                <button class="btn btn-sm btn-outline" id="btn-browse-legacy" style="padding:8px 14px;">Browse .db</button>
              </div>
            </div>

            <div style="display:grid;grid-template-columns:repeat(auto-fit, minmax(220px, 1fr));gap:12px;">
              <div>
                <label for="select-legacy-target-drive" style="display:block;font-size:11px;font-weight:700;color:var(--text-secondary);text-transform:uppercase;margin-bottom:6px;">2. Target USB Drive</label>
                <select id="select-legacy-target-drive" class="form-control" style="width:100%;font-size:13px;padding:8px 10px;">
                  <option value="">Target USB Drive...</option>
                </select>
                <div id="legacy-target-hint" style="display:none;font-size:11px;color:#d68910;margin-top:5px;">
                  This drive already has a vault. Enable "Replace existing data" below to back it up and import your old file.
                </div>
              </div>
              <div>
                <label for="legacy-encrypt-pw" style="display:block;font-size:11px;font-weight:700;color:var(--text-secondary);text-transform:uppercase;margin-bottom:6px;">3. Password Protection (Optional)</label>
                <input type="password" id="legacy-encrypt-pw" class="form-control" placeholder="Set AES-256 password (6+ chars)" style="width:100%;font-size:13px;padding:8px 12px;" autocomplete="new-password">
              </div>
            </div>

            <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;padding-top:10px;border-top:1px solid var(--border);">
              <div style="display:flex;flex-direction:column;gap:8px;">
                <label style="font-size:12.5px;display:flex;align-items:center;gap:8px;cursor:pointer;margin:0;">
                  <input type="checkbox" id="legacy-overwrite-existing">
                  <span>Replace existing data on target drive <span style="color:var(--text-secondary);">(backs up existing drive first)</span></span>
                </label>
                <label style="font-size:12.5px;display:flex;align-items:center;gap:8px;cursor:pointer;margin:0;">
                  <input type="checkbox" id="legacy-remove-original">
                  <span>Remove old PC copy after verification <span style="color:var(--text-secondary);">(recommended: keep unchecked first)</span></span>
                </label>
              </div>
              <button class="btn btn-primary" id="btn-import-legacy" style="font-weight:700;padding:10px 22px;">Import & Verify</button>
            </div>
          </div>

          <div id="legacy-import-status" style="display:none;margin-top:14px;padding:10px 14px;border-radius:8px;background:var(--bg-secondary);border:1px solid var(--border);font-size:12.5px;"></div>
        </div>

        <div class="page-header">
          <h2>Database Snapshots</h2>
          <div class="page-header-actions">
            <button class="btn btn-primary" id="backup-create-btn">Create Snapshot</button>
            <button class="btn btn-secondary" id="backup-update-btn" disabled>Update Selected</button>
            <button class="btn btn-secondary" id="backup-restore-btn" disabled>Restore Selected</button>
          </div>
        </div>
        <div id="backup-content">
          <div class="loading"><div class="spinner"></div></div>
        </div>
        <div id="backup-modal-container"></div>
      </div>
    `;
  },

  async init() {
    await this._load();
    await this._loadStorageInfo();

    document.getElementById('backup-create-btn')?.addEventListener('click', () => this._showCreateBackupDialog());
    document.getElementById('backup-update-btn')?.addEventListener('click', () => this._confirmUpdate());
    document.getElementById('backup-restore-btn')?.addEventListener('click', () => this._confirmRestore());
    document.getElementById('btn-refresh-storage-drives')?.addEventListener('click', async () => {
      await this._loadStorageInfo();
      if (typeof Toast !== 'undefined') Toast.show('Storage drives refreshed', 'info');
    });
    document.getElementById('btn-mirror-clone')?.addEventListener('click', async () => {
      await this._handleMirrorClone();
    });
    document.getElementById('btn-register-primary-drive')?.addEventListener('click', async () => {
      await this._handleRegisterPrimaryDrive();
    });
    document.getElementById('btn-sync-preview')?.addEventListener('click', async () => {
      await this._handleSyncPreview();
    });
    document.getElementById('btn-vault-integrity')?.addEventListener('click', async () => {
      await this._handleIntegrityCheck();
    });
    document.getElementById('btn-detect-legacy')?.addEventListener('click', async () => {
      await this._handleDetectLegacy();
    });
    document.getElementById('btn-browse-legacy')?.addEventListener('click', async () => {
      const res = await API.invoke('vault:pickLegacyDb');
      if (res && res.success && res.filePath) {
        const inp = document.getElementById('legacy-db-path');
        if (inp) inp.value = res.filePath;
      }
    });
    document.getElementById('btn-import-legacy')?.addEventListener('click', async () => {
      await this._handleImportLegacy();
    });
    document.getElementById('select-legacy-target-drive')?.addEventListener('change', () => {
      this._updateLegacyTargetHint();
    });
  },

  _updateLegacyTargetHint() {
    const sel = document.getElementById('select-legacy-target-drive');
    const hint = document.getElementById('legacy-target-hint');
    if (!sel || !hint) return;
    const opt = sel.options[sel.selectedIndex];
    const hasVault = !!(opt && opt.dataset && opt.dataset.hasVault === '1');
    hint.style.display = hasVault ? 'block' : 'none';
  },

  async _loadStorageInfo() {
    try {
      const state = await API.invoke('vault:status');
      const drives = await API.invoke('vault:listDrives') || [];

      const activeEl = document.getElementById('storage-active-drive');
      const sizeEl = document.getElementById('storage-db-size');
      const labelEl = document.getElementById('storage-status-label');
      const lastOpsEl = document.getElementById('storage-last-ops');
      const alertBanner = document.getElementById('storage-alert-banner');
      const dotEl = document.getElementById('storage-status-dot');
      const select = document.getElementById('select-mirror-target-drive');
      const registerPanel = document.getElementById('storage-register-panel');
      const mirrorPanel = document.getElementById('storage-mirror-panel');
      const registerSelect = document.getElementById('select-register-primary-drive');
      const legacySelect = document.getElementById('select-legacy-target-drive');
      const createBtn = document.getElementById('backup-create-btn');

      const isConnected = !!(state && !state.isLocked && state.driveLetter);

      if (isConnected) {
        if (activeEl) {
          activeEl.textContent = `Drive ${state.driveLetter}`;
          activeEl.title = state.vaultId ? `Vault ID: ${state.vaultId}` : '';
        }
        if (sizeEl) {
          sizeEl.textContent = `${state.dbSizeFormatted || 'Ready'} / ${state.freeSpaceFormatted || '--'} free`;
        }
        if (labelEl) {
          const intOk = state.integrityStatus === 'ok';
          labelEl.textContent = intOk ? '🟢 Connected • Integrity OK' : (state.integrityStatus === 'warning' ? '🟠 Integrity Warning' : '🟢 Active & Connected');
          labelEl.style.color = intOk ? '#27ae60' : (state.integrityStatus === 'warning' ? '#e67e22' : '#27ae60');
        }
        if (lastOpsEl) {
          const fmt = (iso) => iso ? new Date(iso).toLocaleDateString() : 'Never';
          lastOpsEl.textContent = `Sync: ${fmt(state.lastSyncAt)} • Bak: ${fmt(state.lastBackupAt)}`;
        }
        if (dotEl) dotEl.style.background = '#27ae60';
        if (registerPanel) registerPanel.style.display = 'none';
        if (mirrorPanel) mirrorPanel.style.display = 'flex';
        if (createBtn) createBtn.disabled = false;
      } else {
        if (activeEl) activeEl.textContent = 'Not set';
        if (sizeEl) sizeEl.textContent = '0.0 KB';
        if (labelEl) {
          labelEl.textContent = '⚪ Ready to configure';
          labelEl.style.color = 'var(--text-secondary)';
        }
        if (lastOpsEl) lastOpsEl.textContent = 'Sync: -- • Bak: --';
        if (dotEl) dotEl.style.background = '#95a5a6';
        if (registerPanel) registerPanel.style.display = 'flex';
        if (mirrorPanel) mirrorPanel.style.display = 'none';
        if (createBtn) createBtn.disabled = true;
      }

      if (alertBanner) {
        const errInfo = state?.lastSaveError || state?.lastError;
        if (errInfo) {
          alertBanner.style.display = 'block';
          alertBanner.style.background = 'rgba(231, 76, 60, 0.15)';
          alertBanner.style.border = '1px solid #e74c3c';
          alertBanner.style.color = '#e74c3c';
          let html = `⚠️ <strong>Storage Error:</strong> ${this._escape(errInfo.message || String(errInfo))}`;
          if (errInfo.hasBackup) {
            html += ` <button class="btn btn-sm btn-danger" id="btn-recover-vault-bak" style="margin-left:10px;">Recover from Backup</button>`;
          }
          alertBanner.innerHTML = html;
          document.getElementById('btn-recover-vault-bak')?.addEventListener('click', async () => {
            if (!confirm('Restore database from the verified backup copy? The damaged file will be archived first.')) return;
            const r = await API.invoke('vault:recover', { driveLetter: errInfo.driveLetter, backupPath: errInfo.backupPath });
            if (r && r.success) {
              Toast.success('Database recovered successfully! Reloading...');
              await APP_STATE.initialize();
              if (typeof APP !== 'undefined') APP.render();
            } else {
              Toast.error('Recovery failed: ' + (r?.error || 'Unknown error'));
            }
          });
        } else {
          alertBanner.style.display = 'none';
        }
      }

      if (registerSelect) {
        if (drives.length > 0) {
          registerSelect.innerHTML = '<option value="">-- Select Removable Drive --</option>' +
            drives.map(d => `<option value="${this._escape(d.driveLetter)}">${this._escape(d.driveLetter)} (${this._escape(d.label || 'Removable Drive')}${d.hasVault ? ' - Existing data found' : ''})</option>`).join('');
        } else {
          registerSelect.innerHTML = '<option value="">No removable drives found (Insert USB)</option>';
        }
      }

      if (legacySelect) {
        if (drives.length > 0) {
          legacySelect.innerHTML = '<option value="">-- Target USB Drive --</option>' +
            drives.map(d => {
              const selected = state?.driveLetter && d.driveLetter === state.driveLetter ? ' selected' : '';
              const tag = d.hasVault ? ' • Has existing data' : ' • Empty';
              return `<option value="${this._escape(d.driveLetter)}" data-has-vault="${d.hasVault ? '1' : '0'}"${selected}>${this._escape(d.driveLetter)} (${this._escape(d.label || 'Removable Drive')}${tag})</option>`;
            }).join('');
        } else {
          legacySelect.innerHTML = '<option value="">No USB drive detected</option>';
        }
        this._updateLegacyTargetHint();
      }

      if (select) {
        const available = drives.filter(d => d.driveLetter !== state?.driveLetter);
        if (available.length > 0) {
          select.innerHTML = '<option value="">-- Select Target Pen Drive --</option>' +
            available.map(d => `<option value="${this._escape(d.driveLetter)}">${this._escape(d.driveLetter)} (${this._escape(d.label || 'Removable Drive')}${d.hasVault ? ' - Has data' : ''})</option>`).join('');
        } else {
          select.innerHTML = '<option value="">No second drive detected (Insert 2nd USB)</option>';
        }
      }
    } catch (err) {
      console.warn('Storage info query notice:', err);
    }
  },

  async _handleRegisterPrimaryDrive() {
    const select = document.getElementById('select-register-primary-drive');
    const targetDrive = select ? select.value : '';

    if (!targetDrive) {
      Toast.error('Please select a removable drive to initialize.');
      return;
    }

    if (!confirm(`Initialize ${targetDrive} as your primary storage drive?\n\nAll shop records, bills, and loans will be saved only on this drive.`)) {
      return;
    }

    const btn = document.getElementById('btn-register-primary-drive');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Initializing...';
    }

    try {
      const res = await API.invoke('vault:init', { driveLetter: targetDrive, shopName: 'Jwellers Edith' });
      if (res && res.success) {
        API.clearToken();
        APP_STATE.reset();
        if (typeof APP !== 'undefined' && APP._applyVaultState) {
          APP._applyVaultState(res.state);
        }
        Toast.success(`Storage drive ${res.state.driveLetter} initialized! Create your account on the drive.`);
        await APP_STATE.initialize();
        if (typeof APP !== 'undefined' && APP.render) {
          APP.render();
        }
      } else {
        Toast.error('Drive initialization failed: ' + (res?.error || 'Unknown error'));
      }
    } catch (err) {
      Toast.error('Drive initialization error: ' + err.message);
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Initialize Drive';
      }
    }
  },

  async _handleMirrorClone() {
    const select = document.getElementById('select-mirror-target-drive');
    const targetDrive = select ? select.value : '';

    if (!targetDrive) {
      alert('Please choose a target USB drive to create the mirror copy.');
      return;
    }

    if (!confirm(`Create mirror copy of your shop database to ${targetDrive}? This will overwrite existing data on ${targetDrive}.`)) {
      return;
    }

    const btn = document.getElementById('btn-mirror-clone');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Copying...';
    }

    try {
      const res = await API.invoke('vault:clone', { targetDrive });
      if (res && res.success) {
        if (typeof Toast !== 'undefined') {
          Toast.show(`Mirror copy successfully created on ${targetDrive}! (Verified)`, 'success');
        } else {
          alert(`Mirror copy successfully created on ${targetDrive}!`);
        }
        await this._loadStorageInfo();
      } else {
        alert('Mirror copy failed: ' + (res?.error || 'Unknown error'));
      }
    } catch (err) {
      alert('Mirror copy error: ' + err.message);
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = '💾 Mirror Copy';
      }
    }
  },

  async _handleIntegrityCheck() {
    const resultBox = document.getElementById('storage-sync-result');
    const btn = document.getElementById('btn-vault-integrity');
    if (btn) { btn.disabled = true; btn.textContent = 'Checking...'; }
    try {
      const res = await API.invoke('vault:integrityCheck');
      if (resultBox) {
        resultBox.style.display = 'block';
        if (res && res.success && res.report && res.report.mounted) {
          const r = res.report;
          const counts = r.tableCounts || {};
          resultBox.innerHTML = `
            <div style="font-weight:700;color:${r.ok ? '#27ae60' : '#e74c3c'};margin-bottom:6px;">
              ${r.ok ? '✅ Database Integrity Verified (OK)' : '⚠️ Integrity Issues Detected: ' + this._escape(r.integrityCheck)}
            </div>
            <div style="font-size:12px;color:var(--text-secondary);">
              Drive: <strong>${this._escape(r.driveLetter || '')}</strong> •
              FK Errors: <strong>${(r.foreignKeyErrors || []).length}</strong> •
              Temp Files Cleaned: <strong>${r.recoveredTempFiles || 0}</strong> •
              Customers: <strong>${counts.customers ?? '--'}</strong> •
              Bills: <strong>${counts.bills ?? '--'}</strong> •
              Girvi: <strong>${counts.girvi_loans ?? '--'}</strong>
            </div>`;
        } else {
          resultBox.textContent = 'Integrity check notice: ' + (res?.report?.error || res?.error || 'Drive not mounted');
        }
      }
    } catch (err) {
      if (resultBox) {
        resultBox.style.display = 'block';
        resultBox.textContent = 'Integrity check error: ' + err.message;
      }
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '🔍 Verify Integrity'; }
    }
  },

  async _handleSyncPreview() {
    const select = document.getElementById('select-mirror-target-drive');
    const targetDrive = select ? select.value : '';
    const resultBox = document.getElementById('storage-sync-result');
    if (!targetDrive) {
      Toast.error('Select a 2nd drive first to preview two-way sync.');
      return;
    }

    const remotePassword = document.getElementById('sync-remote-password')?.value || null;
    const btn = document.getElementById('btn-sync-preview');
    if (btn) { btn.disabled = true; btn.textContent = 'Scanning...'; }
    try {
      const res = await API.invoke('vault:syncPreview', { targetDrive, remotePassword });
      if (!resultBox) return;
      resultBox.style.display = 'block';
      if (!res || !res.success) {
        resultBox.innerHTML = `<div style="color:#e74c3c;">Sync preview failed: ${this._escape(res?.error || 'Unknown error')}</div>`;
        return;
      }
      const p = res.preview;
      const s = p.summary;
      if (!p.compatible) {
        resultBox.innerHTML = `<div style="color:#e74c3c;">⚠️ ${this._escape(p.identity.reason || 'Incompatible vaults')}</div>`;
        return;
      }

      const conflictRowsHtml = (p.conflicts || []).map((c, idx) => {
        const cid = `${c.table}:${c.key}`;
        const diffs = (c.differingFields || [])
          .map(d => `${this._escape(d.field)}: <strong>${this._escape(String(d.localValue ?? ''))}</strong> vs <strong>${this._escape(String(d.remoteValue ?? ''))}</strong>`)
          .join(' • ');
        return `
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:6px 8px;margin-top:6px;background:var(--bg-card);border:1px solid var(--border);border-radius:6px;flex-wrap:wrap;">
            <div style="font-size:11px;flex:1;min-width:180px;">
              <strong>${this._escape(c.table)}</strong> (${this._escape(c.key)})${c.deleteConflict ? ' <span style="color:#e74c3c;font-weight:700;">[DELETE CONFLICT]</span>' : ''}
              <div style="color:var(--text-secondary);margin-top:2px;">${diffs || 'Record state differs'}</div>
            </div>
            <select class="sync-conflict-item-select" data-conflict-id="${this._escape(cid)}" style="background:var(--bg-secondary);color:var(--text);border:1px solid var(--border);border-radius:4px;padding:4px 6px;font-size:11px;">
              <option value="skip">Skip</option>
              <option value="keep_local">Keep Active</option>
              <option value="keep_remote">Keep ${this._escape(targetDrive)}</option>
            </select>
          </div>`;
      }).join('');

      resultBox.innerHTML = `
        <div style="font-weight:700;margin-bottom:6px;">Two-Way Sync Preview (Active ↔ ${this._escape(targetDrive)})</div>
        <div style="font-size:12px;color:var(--text-secondary);margin-bottom:10px;">
          Pull to active: <strong>${s.additionsToLocal}</strong> •
          Push to ${this._escape(targetDrive)}: <strong>${s.additionsToRemote}</strong> •
          Conflicts: <strong>${s.conflicts}</strong> •
          Deletion tombstones: <strong>${s.deletions}</strong>
        </div>
        ${conflictRowsHtml ? `<div style="margin-bottom:10px;"><div style="font-size:12px;font-weight:600;margin-bottom:4px;">Resolve Conflicts (Per Record):</div>${conflictRowsHtml}</div>` : ''}
        ${s.totalChanges === 0
          ? '<div style="color:#27ae60;font-weight:600;">✅ Both drives are already in sync.</div>'
          : `<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
              <select id="select-sync-conflict-policy" style="background:var(--bg-card);color:var(--text);border:1px solid var(--border);border-radius:6px;padding:5px 8px;font-size:12px;">
                <option value="skip">Default: Skip Unresolved</option>
                <option value="keep_local">Default: Keep Active Drive</option>
                <option value="keep_remote">Default: Keep ${this._escape(targetDrive)}</option>
              </select>
              <button class="btn btn-sm btn-primary" id="btn-sync-commit" style="font-weight:700;">✅ Commit Verified Sync</button>
            </div>`
        }`;

      document.getElementById('btn-sync-commit')?.addEventListener('click', async () => {
        const policy = document.getElementById('select-sync-conflict-policy')?.value || 'skip';
        const conflictDecisions = {};
        document.querySelectorAll('.sync-conflict-item-select').forEach(el => {
          conflictDecisions[el.dataset.conflictId] = el.value;
        });
        if (!confirm('Create pre-sync safety backups on both drives and run verified two-way merge?')) return;
        const commitBtn = document.getElementById('btn-sync-commit');
        if (commitBtn) { commitBtn.disabled = true; commitBtn.textContent = 'Syncing...'; }
        const execRes = await API.invoke('vault:syncExecute', {
          targetDrive,
          remotePassword,
          conflictPolicy: policy,
          conflictDecisions
        });
        if (execRes && execRes.success) {
          const st = execRes.result.stats;
          Toast.success(`Sync complete! +${st.addedToLocal} local, +${st.addedToRemote} remote, ${st.conflictsSkipped} skipped.`);
          await this._loadStorageInfo();
          resultBox.innerHTML = `<div style="color:#27ae60;font-weight:600;">✅ Verified two-way sync complete (+${st.addedToLocal} active, +${st.addedToRemote} ${this._escape(targetDrive)}, ${st.conflictsResolved} resolved, ${st.conflictsSkipped} skipped). Pre-sync backups saved on both drives.</div>`;
        } else {
          resultBox.innerHTML = `<div style="color:#e74c3c;">Sync failed and rolled back: ${this._escape(execRes?.error || 'Unknown error')}</div>`;
        }
      });
    } catch (err) {
      if (resultBox) {
        resultBox.style.display = 'block';
        resultBox.textContent = 'Sync preview error: ' + err.message;
      }
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '🔄 Preview 2-Way Sync'; }
    }
  },

  async _handleDetectLegacy() {
    const statusEl = document.getElementById('legacy-import-status');
    const pathInput = document.getElementById('legacy-db-path');
    if (statusEl) { statusEl.style.display = 'block'; statusEl.textContent = 'Scanning standard old database locations...'; }
    try {
      const res = await API.invoke('vault:detectLegacy');
      const dbs = res && res.databases ? res.databases.filter(d => d.valid) : [];
      if (dbs.length === 0) {
        if (statusEl) statusEl.innerHTML = '<span style="color:var(--text-secondary);">No legacy local database found automatically. Use Browse .db to choose a file manually.</span>';
        return;
      }
      const first = dbs[0];
      if (pathInput && !pathInput.value) pathInput.value = first.path;
      if (statusEl) {
        statusEl.innerHTML = dbs.map(d =>
          `<div style="margin-top:4px;color:#27ae60;">✅ Found: <strong>${this._escape(d.path)}</strong> (Customers: ${d.counts.customers}, Bills: ${d.counts.bills}, Girvi: ${d.counts.girvi_loans}, Schema v${d.schemaVersion})</div>`
        ).join('');
      }
    } catch (err) {
      if (statusEl) statusEl.innerHTML = `<span style="color:#e74c3c;">Scan error: ${this._escape(err.message)}</span>`;
    }
  },

  async _handleImportLegacy() {
    const sourceDbPath = (document.getElementById('legacy-db-path')?.value || '').trim();
    const sel = document.getElementById('select-legacy-target-drive');
    const targetDrive = sel?.value || '';
    const selectedOpt = sel && sel.selectedIndex >= 0 ? sel.options[sel.selectedIndex] : null;
    const targetHasVault = !!(selectedOpt && selectedOpt.dataset && selectedOpt.dataset.hasVault === '1');
    const encryptionPassword = document.getElementById('legacy-encrypt-pw')?.value || null;
    const allowOverwriteExisting = !!document.getElementById('legacy-overwrite-existing')?.checked;
    const removeOriginal = !!document.getElementById('legacy-remove-original')?.checked;
    const statusEl = document.getElementById('legacy-import-status');
    const btn = document.getElementById('btn-import-legacy');

    if (!sourceDbPath) { Toast.error('Select a legacy .db file first.'); return; }
    if (!targetDrive) { Toast.error('Select a target USB drive.'); return; }
    if (encryptionPassword && encryptionPassword.length < 6) {
      Toast.error('Encryption password must be at least 6 characters.');
      return;
    }
    if (targetHasVault && !allowOverwriteExisting) {
      if (statusEl) {
        statusEl.style.display = 'block';
        statusEl.innerHTML = '<span style="color:#d68910;font-weight:600;">Target drive already has existing data. Check "Replace existing data on target drive" above (a full safety backup is created automatically first), or choose an empty USB drive.</span>';
      }
      Toast.warning('Enable "Replace existing data on target drive" to import onto this drive.');
      return;
    }

    const lines = [
      `Import "${sourceDbPath}" onto drive ${targetDrive}?`,
      '',
      '• A verified safety backup of the old file will be created first.',
      targetHasVault ? '• The existing data on this drive will ALSO be backed up before replacing.' : '• Drive will be initialized with your imported data.',
      removeOriginal ? '• After 100% verification, the old PC copy will be REMOVED.' : '• The old PC copy will be KEPT safely.'
    ];
    if (!confirm(lines.join('\n'))) return;

    if (btn) { btn.disabled = true; btn.textContent = 'Importing & Verifying...'; }
    if (statusEl) { statusEl.style.display = 'block'; statusEl.textContent = 'Creating safety backups, migrating to schema v8, and verifying integrity...'; }

    try {
      const res = await API.invoke('vault:importLegacy', {
        sourceDbPath,
        targetDrive,
        encryptionPassword,
        removeOriginal,
        allowOverwriteExisting
      });
      if (res && res.success) {
        const r = res.result;
        Toast.success(`Imported & verified onto ${r.targetDrive}!`);
        if (statusEl) {
          statusEl.innerHTML = `<div style="color:#27ae60;font-weight:600;">✅ Import verified (Schema v${r.preSchemaVersion} → v${r.postSchemaVersion}, Customers: ${r.recordCounts.customers}, Bills: ${r.recordCounts.bills}, Girvi: ${r.recordCounts.girvi_loans}, Encrypted: ${r.encrypted ? 'Yes (AES-256-GCM)' : 'No'}, Old copy: ${r.originalRemoved ? 'Removed' : 'Kept'}).</div>` +
            (r.replacedActiveVault ? `<div style="margin-top:6px;color:var(--text-secondary);">Active drive updated. Redirecting to Sign In so you can log in with your imported account...</div>` : '');
        }
        if (r.replacedActiveVault) {
          setTimeout(async () => {
            try { await API.invoke('auth:logout', { token: API.getToken() }); } catch (_) {}
            API.clearToken();
            APP_STATE.reset();
            APP.render();
          }, 1500);
        } else {
          await this._loadStorageInfo();
        }
      } else {
        if (statusEl) statusEl.innerHTML = `<span style="color:#e74c3c;">Import aborted (original untouched): ${this._escape(res?.error || 'Unknown error')}</span>`;
      }
    } catch (err) {
      if (statusEl) statusEl.innerHTML = `<span style="color:#e74c3c;">Import error (original untouched): ${this._escape(err.message)}</span>`;
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Import & Verify'; }
    }
  },

  async _load() {
    try {
      this._backups = await API.invoke('backup:list', { limit: 50 }) || [];
      this._renderList();
    } catch (err) {
      document.getElementById('backup-content').innerHTML = `
        <div class="alert alert-error">Failed to load backups: ${this._escape(err.message)}</div>`;
    }
  },

  _renderList() {
    const container = document.getElementById('backup-content');
    if (!container) return;

    if (!this._backups || this._backups.length === 0) {
      container.innerHTML = `
        <div class="empty-state">
          <h3>No backups yet</h3>
          <p>Create your first backup to protect your business data.</p>
        </div>`;
      return;
    }

    container.innerHTML = `
      <div class="backup-list">
        <table class="data-table">
          <thead>
            <tr>
              <th style="width:30px"></th>
              <th>Date</th>
              <th>Type</th>
              <th>Location</th>
              <th>Size</th>
              <th>Status</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            ${this._backups.map(b => this._renderBackupRow(b)).join('')}
          </tbody>
        </table>
      </div>`;

    this._bindRowEvents();
  },

  _renderBackupRow(b) {
    const date = b.created_at ? new Date(b.created_at + 'T00:00:00').toLocaleString() : '--';
    const selected = this._selectedBackup && this._selectedBackup.id === b.id;
    const location = b.backup_location || '--';
    const size = b.file_size ? this._formatSize(b.file_size) : '--';

    return `
      <tr class="backup-row ${selected ? 'backup-row-selected' : ''}" data-index="${b.id}">
        <td><input type="radio" name="backup-select" value="${b.id}" ${selected ? 'checked' : ''}></td>
        <td>${date}</td>
        <td><span class="badge badge-${b.backup_type === 'local' ? 'info' : 'warning'}">${this._escape(b.backup_type || 'local')}</span></td>
        <td class="text-muted" title="${this._escape(location)}">${this._escape(this._shortPath(location))}</td>
        <td>${size}</td>
        <td><span class="badge badge-${b.verification_status === 'verified' ? 'success' : 'warning'}">${this._escape(b.verification_status || 'unknown')}</span></td>
        <td>
          <button class="btn btn-sm btn-secondary backup-verify-btn" data-id="${b.id}">Verify</button>
          <button class="btn btn-sm btn-danger backup-delete-btn" data-id="${b.id}">Delete</button>
        </td>
      </tr>`;
  },

  _bindRowEvents() {
    document.querySelectorAll('input[name="backup-select"]').forEach(radio => {
      radio.addEventListener('change', () => {
        const id = parseInt(radio.value, 10);
        this._selectedBackup = this._backups.find(b => b.id === id) || null;
        const restoreBtn = document.getElementById('backup-restore-btn');
        const updateBtn = document.getElementById('backup-update-btn');
        if (restoreBtn) restoreBtn.disabled = !this._selectedBackup;
        if (updateBtn) updateBtn.disabled = !this._selectedBackup;
        this._renderList();
      });
    });

    document.querySelectorAll('.backup-verify-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const backup = this._backups.find(b => b.id === parseInt(btn.dataset.id));
        if (!backup || !backup.backup_location) {
          Toast.show('No backup file location available', 'error');
          return;
        }
        try {
          const result = await API.invoke('backup:verify', { backupPath: backup.backup_location });
          if (result && result.valid) {
            Toast.show('Backup verified — SHA-256: ' + (result.fileHash || '').slice(0, 16) + '...', 'success');
          } else {
            Toast.show('Backup invalid: ' + (result && result.error || 'Unknown'), 'error');
          }
        } catch (err) {
          Toast.show('Verification failed: ' + err.message, 'error');
        }
      });
    });

    document.querySelectorAll('.backup-delete-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = parseInt(btn.dataset.id, 10);
        const backup = this._backups.find(b => b.id === id);
        if (!backup) return;
        
        const pathShort = this._shortPath(backup.backup_location || '');
        if (!confirm(`Are you sure you want to permanently delete backup "${pathShort}"?\nThis will delete the backup files from disk and remove it from history.`)) {
          return;
        }

        try {
          const result = await API.invoke('backup:delete', { id: backup.id, backupPath: backup.backup_location });
          if (result && result.success) {
            Toast.show('Backup deleted successfully', 'success');
            this._selectedBackup = null;
            const restoreBtn = document.getElementById('backup-restore-btn');
            const updateBtn = document.getElementById('backup-update-btn');
            if (restoreBtn) restoreBtn.disabled = true;
            if (updateBtn) updateBtn.disabled = true;
            await this._load();
          } else {
            Toast.show('Failed to delete: ' + (result.message || 'Unknown error'), 'error');
          }
        } catch (err) {
          Toast.show('Failed to delete: ' + err.message, 'error');
        }
      });
    });
  },

  _showCreateBackupDialog() {
    const container = document.getElementById('backup-modal-container');
    container.innerHTML = `
      <div class="modal-overlay" id="backup-create-modal">
        <div class="modal">
          <div class="modal-header">
            <h2>Create Backup</h2>
            <button class="modal-close" id="backup-create-close">&times;</button>
          </div>
          <div class="modal-body">
            <div id="backup-create-alert"></div>
            <p>Choose where to save the backup:</p>
            <div class="form-group">
              <label for="backup-location">Backup Location</label>
              <input type="text" id="backup-location" class="form-control" placeholder="Default backup directory">
            </div>
            <p class="text-muted" style="font-size:13px;margin-top:8px">Leave empty to use the default backup directory.</p>
          </div>
          <div class="modal-footer">
            <button class="btn btn-secondary" id="backup-create-cancel">Cancel</button>
            <button class="btn btn-primary" id="backup-create-confirm">Create Backup</button>
          </div>
        </div>
      </div>`;

    document.getElementById('backup-create-close').addEventListener('click', () => container.innerHTML = '');
    document.getElementById('backup-create-cancel').addEventListener('click', () => container.innerHTML = '');
    container.addEventListener('click', e => { if (e.target.id === 'backup-create-modal') container.innerHTML = ''; });
    document.getElementById('backup-create-confirm').addEventListener('click', async () => {
      const btn = document.getElementById('backup-create-confirm');
      btn.disabled = true;
      btn.textContent = 'Creating...';
      try {
        const backupDir = document.getElementById('backup-location').value.trim() || null;
        const result = await API.invoke('backup:create', { backupDir });
        container.innerHTML = '';
        Toast.success('Backup created: ' + (result.fileName || ''));
        await this._load();
      } catch (err) {
        document.getElementById('backup-create-alert').innerHTML =
          `<div class="alert alert-error">${this._escape(err.message)}</div>`;
      } finally {
        btn.disabled = false;
        btn.textContent = 'Create Backup';
      }
    });
  },

  _confirmRestore() {
    if (!this._selectedBackup) return;
    const container = document.getElementById('backup-modal-container');
    container.innerHTML = `
      <div class="modal-overlay" id="restore-modal">
        <div class="modal">
          <div class="modal-header">
            <h2>Restore Backup</h2>
            <button class="modal-close" id="restore-close">&times;</button>
          </div>
          <div class="modal-body">
            <div class="alert alert-warning">
              <strong>⚠ Warning!</strong> Restoring will replace all current data with the backup.
              This cannot be undone.
            </div>
            <p>Backup: <strong>${this._escape(this._selectedBackup.backup_location || '')}</strong></p>
            <p>Date: ${this._selectedBackup.created_at || 'Unknown'}</p>
          </div>
          <div class="modal-footer">
            <button class="btn btn-secondary" id="restore-cancel">Cancel</button>
            <button class="btn btn-danger" id="restore-confirm">Restore Backup</button>
          </div>
        </div>
      </div>`;

    document.getElementById('restore-close').addEventListener('click', () => container.innerHTML = '');
    document.getElementById('restore-cancel').addEventListener('click', () => container.innerHTML = '');
    document.getElementById('restore-confirm').addEventListener('click', async () => {
      const btn = document.getElementById('restore-confirm');
      btn.disabled = true;
      btn.textContent = 'Restoring...';
      try {
        await API.invoke('backup:restore', { backupPath: this._selectedBackup.backup_location });
        container.innerHTML = '';
        Toast.success('Backup restored. Reloading...');
        setTimeout(() => location.reload(), 2000);
      } catch (err) {
        document.getElementById('restore-modal').querySelector('.modal-body').innerHTML +=
          `<div class="alert alert-error" style="margin-top:12px">${this._escape(err.message)}</div>`;
      } finally {
        btn.disabled = false;
        btn.textContent = 'Restore Backup';
      }
    });
  },

  _confirmUpdate() {
    if (!this._selectedBackup) return;
    const container = document.getElementById('backup-modal-container');
    container.innerHTML = `
      <div class="modal-overlay" id="update-modal">
        <div class="modal">
          <div class="modal-header">
            <h2>Update Backup</h2>
            <button class="modal-close" id="update-close">&times;</button>
          </div>
          <div class="modal-body">
            <div class="alert alert-warning">
              <strong>⚠ Notice:</strong> This will overwrite the database file and Excel CSV spreadsheets inside this backup folder with your current live database data.
            </div>
            <p>Backup Folder: <strong>${this._escape(this._shortPath(this._selectedBackup.backup_location))}</strong></p>
            <p>Last Saved: ${this._selectedBackup.created_at || 'Unknown'}</p>
          </div>
          <div class="modal-footer">
            <button class="btn btn-secondary" id="update-cancel">Cancel</button>
            <button class="btn btn-primary" id="update-confirm">Update Now</button>
          </div>
        </div>
      </div>`;

    document.getElementById('update-close').addEventListener('click', () => container.innerHTML = '');
    document.getElementById('update-cancel').addEventListener('click', () => container.innerHTML = '');
    container.addEventListener('click', e => { if (e.target.id === 'update-modal') container.innerHTML = ''; });
    document.getElementById('update-confirm').addEventListener('click', async () => {
      const btn = document.getElementById('update-confirm');
      btn.disabled = true;
      btn.textContent = 'Updating...';
      try {
        await API.invoke('backup:update', { backupPath: this._selectedBackup.backup_location });
        container.innerHTML = '';
        Toast.show('Backup folder updated successfully!', 'success');
        await this._load();
      } catch (err) {
        document.getElementById('update-modal').querySelector('.modal-body').innerHTML +=
          `<div class="alert alert-error" style="margin-top:12px">${this._escape(err.message)}</div>`;
      } finally {
        btn.disabled = false;
        btn.textContent = 'Update Now';
      }
    });
  },

  _formatSize(bytes) {
    if (!bytes) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    let i = 0;
    let size = bytes;
    while (size >= 1024 && i < units.length - 1) { size /= 1024; i++; }
    return size.toFixed(1) + ' ' + units[i];
  },

  _shortPath(p) {
    if (!p) return '';
    const parts = p.replace(/\\/g, '/').split('/');
    if (parts.length <= 3) return p;
    return parts.slice(0, 2).join('/') + '/.../' + parts[parts.length - 1];
  },

  _escape(str) {
    if (!str) return '';
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
  }
};

window.BACKUP_SCREEN = BACKUP_SCREEN;