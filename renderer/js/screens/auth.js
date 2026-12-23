const AUTH_SCREEN = {
  render() {
    return `
      <div class="auth-screen" style="position:relative;">
        <button id="auth-theme-toggle" class="btn btn-sm btn-outline" style="position:absolute;top:20px;right:20px;font-weight:600;z-index:10;cursor:pointer;" title="Toggle Light / Dark Mode">
          <span id="auth-theme-icon">🌙</span> <span id="auth-theme-label">Dark</span>
        </button>
        <div class="auth-left">
          <div class="auth-brand">
            <div class="auth-brand-icon"><img src="../assets/icon.png" alt="Jwellers Edith"></div>
            <h1>Jwellers Edith</h1>
            <p>Professional Jewellery Shop Management</p>
            <div class="brand-subtle">AD's Creation</div>
          </div>
        </div>
        <div class="auth-right" id="auth-right">
          ${this._renderLoginForm()}
        </div>
      </div>
    `;
  },

  _renderLoginForm(opts = {}) {
    const readOnly = !!opts.readOnly;
    const hasOwner = !!opts.hasOwner;
    return `
      <div class="auth-card">
        <h2>Welcome Back</h2>
        <p class="auth-subtitle">Sign in to your account</p>
        ${readOnly ? `<div class="alert" style="background:rgba(243,156,18,0.12);border:1px solid rgba(243,156,18,0.35);color:#d68910;font-size:12px;margin-bottom:14px;padding:10px 12px;border-radius:6px;">
          Read-only / Storage not connected. Connect your storage drive to sign in, or configure a new drive below.
        </div>` : ''}
        <div id="auth-alert"></div>
        <form id="login-form" onsubmit="return false">
          <div class="form-group">
            <label for="login-username">Username</label>
            <input type="text" id="login-username" class="form-control" placeholder="Enter username" autocomplete="username" autofocus>
          </div>
          <div class="form-group">
            <label for="login-password">Password</label>
            <div class="password-wrapper">
              <input type="password" id="login-password" class="form-control" placeholder="Enter password" autocomplete="current-password">
              <button type="button" class="password-toggle" id="toggle-password" tabindex="-1">Show</button>
            </div>
          </div>
          <button type="submit" id="login-btn" class="btn btn-primary btn-lg" style="width:100%;margin-top:8px">Sign In</button>
        </form>
        <div class="auth-footer" style="margin-top:18px;display:flex;flex-direction:column;gap:8px;align-items:center;">
          ${(!readOnly && !hasOwner) ? `<a id="goto-create-owner">Create Owner Account</a>` : ''}
          ${readOnly ? `<a id="goto-setup-drive" style="font-weight:600;">Setup First Storage Drive</a>` : ''}
        </div>
      </div>
    `;
  },

  _renderUnlockDriveForm(driveLetter) {
    return `
      <div class="auth-card">
        <h2>Unlock Storage Drive</h2>
        <p class="auth-subtitle">Drive ${this._escapeHtml(driveLetter || '')} is encrypted (AES-256-GCM)</p>
        <div id="auth-alert"></div>
        <form id="unlock-drive-form" onsubmit="return false">
          <div class="form-group">
            <label for="unlock-password">Storage Password</label>
            <div class="password-wrapper">
              <input type="password" id="unlock-password" class="form-control" placeholder="Enter encryption password" autofocus>
              <button type="button" class="password-toggle" id="toggle-unlock-pw" tabindex="-1">Show</button>
            </div>
          </div>
          <button type="submit" id="unlock-btn" class="btn btn-primary btn-lg" style="width:100%;margin-top:8px">Unlock Drive</button>
        </form>
        <div class="auth-footer" style="margin-top:16px;display:flex;justify-content:center;gap:14px;">
          <a id="goto-setup-from-unlock">← Change / Setup Drive</a>
        </div>
      </div>
    `;
  },

  _renderSetupDriveForm(opts = {}) {
    const backLabel = opts.fromCreateOwner ? '← Back to Owner Setup' : '← Back to Sign In';
    return `
      <div class="auth-card">
        <h2>Setup Storage Drive</h2>
        <p class="auth-subtitle">Select a removable drive to create your encrypted storage</p>
        <div id="auth-alert"></div>
        <form id="setup-drive-form" onsubmit="return false">
          <div class="form-group">
            <label for="setup-drive-select">Removable Drive</label>
            <select id="setup-drive-select" class="form-control">
              <option value="">Scanning drives...</option>
            </select>
          </div>
          <div class="form-group">
            <label for="setup-drive-enc-pw">Storage Encryption Password (optional, recommended)</label>
            <input type="password" id="setup-drive-enc-pw" class="form-control" placeholder="At least 6 characters (AES-256-GCM)" autocomplete="new-password">
          </div>
          <button type="submit" id="setup-drive-btn" class="btn btn-primary btn-lg" style="width:100%;margin-top:8px">Initialize Storage Drive</button>
        </form>
        <div class="auth-footer" style="margin-top:16px;display:flex;justify-content:center;gap:14px;flex-wrap:wrap;">
          <a id="goto-import-from-setup">Import Old Data (.db)</a>
          <a id="goto-login-from-setup">${backLabel}</a>
          ${opts.fromCreateOwner ? `<a id="goto-readonly-from-setup">Sign In Screen</a>` : ''}
        </div>
      </div>
    `;
  },

  _renderImportLegacyForm() {
    return `
      <div class="auth-card">
        <h2>Import Old Data</h2>
        <p class="auth-subtitle">Move your existing local .db database directly onto a USB drive</p>
        <div id="auth-alert"></div>
        <form id="auth-import-legacy-form" onsubmit="return false">
          <div class="form-group">
            <label for="auth-legacy-path">Old Database File (.db)</label>
            <div style="display:flex;gap:8px;">
              <input type="text" id="auth-legacy-path" class="form-control" placeholder="Select old jwellers_edith.db...">
              <button type="button" class="btn btn-sm btn-outline" id="auth-legacy-browse" style="white-space:nowrap;">Browse</button>
              <button type="button" class="btn btn-sm btn-outline" id="auth-legacy-scan" style="white-space:nowrap;">Scan</button>
            </div>
          </div>
          <div class="form-group">
            <label for="auth-legacy-drive">Target USB Drive</label>
            <select id="auth-legacy-drive" class="form-control">
              <option value="">Scanning drives...</option>
            </select>
          </div>
          <div class="form-group">
            <label for="auth-legacy-pw">Encryption Password (optional)</label>
            <input type="password" id="auth-legacy-pw" class="form-control" placeholder="At least 6 characters (AES-256-GCM)" autocomplete="new-password">
          </div>
          <div class="form-group" style="display:flex;align-items:center;gap:8px;margin-top:4px;">
            <input type="checkbox" id="auth-legacy-overwrite">
            <label for="auth-legacy-overwrite" style="margin:0;font-size:12px;cursor:pointer;">Replace existing data on drive (safety backup created first)</label>
          </div>
          <button type="submit" id="auth-legacy-submit" class="btn btn-primary btn-lg" style="width:100%;margin-top:8px">Import & Verify</button>
        </form>
        <div class="auth-footer" style="margin-top:16px;display:flex;justify-content:center;gap:14px;">
          <a id="goto-setup-from-import">← Back to Drive Setup</a>
        </div>
      </div>
    `;
  },

  _renderCreateOwnerForm(opts = {}) {
    return `
      <div class="auth-card">
        <h2>Welcome to Jwellers Edith</h2>
        <p class="auth-subtitle">One-time Owner setup on drive ${this._escapeHtml(opts.driveLetter || '')}</p>
        <div id="auth-alert"></div>
        <form id="create-owner-form" onsubmit="return false">
          <div class="form-group">
            <label for="owner-name">Name</label>
            <input type="text" id="owner-name" class="form-control" placeholder="Your full name" autocomplete="name" autofocus>
          </div>
          <div class="form-group">
            <label for="owner-username">Username</label>
            <input type="text" id="owner-username" class="form-control" placeholder="Choose a username" autocomplete="username">
          </div>
          <div class="form-group">
            <label for="owner-phone">Phone (optional)</label>
            <input type="tel" id="owner-phone" class="form-control" placeholder="Phone number" autocomplete="tel">
          </div>
          <div class="form-group">
            <label for="owner-password">Password</label>
            <div class="password-wrapper">
              <input type="password" id="owner-password" class="form-control" placeholder="At least 6 characters" autocomplete="new-password">
              <button type="button" class="password-toggle" id="toggle-password1" tabindex="-1">Show</button>
            </div>
          </div>
          <div class="form-group">
            <label for="owner-confirm">Confirm Password</label>
            <div class="password-wrapper">
              <input type="password" id="owner-confirm" class="form-control" placeholder="Repeat password" autocomplete="new-password">
              <button type="button" class="password-toggle" id="toggle-password2" tabindex="-1">Show</button>
            </div>
          </div>
          ${!opts.isEncrypted ? `
          <div class="form-group" style="display:flex;align-items:center;gap:8px;margin-top:6px;">
            <input type="checkbox" id="owner-encrypt-drive" checked>
            <label for="owner-encrypt-drive" style="margin:0;font-size:12px;cursor:pointer;">Encrypt storage drive with this password (AES-256-GCM)</label>
          </div>` : ''}
          <button type="submit" id="create-owner-btn" class="btn btn-primary btn-lg" style="width:100%;margin-top:8px">Create Owner Account</button>
        </form>
        <div class="auth-footer" style="margin-top:16px;display:flex;justify-content:center;gap:14px;flex-wrap:wrap;">
          <a id="goto-change-drive-from-owner">← Back / Change Drive</a>
          <a id="goto-login">Go to Sign In</a>
        </div>
      </div>
    `;
  },

  showLogin(opts = {}) {
    const el = document.getElementById('auth-right');
    if (el) el.innerHTML = this._renderLoginForm(opts);
    this._bindLoginEvents();
    this._bindAuthThemeToggle();
  },

  showUnlockDrive(driveLetter) {
    const el = document.getElementById('auth-right');
    if (el) el.innerHTML = this._renderUnlockDriveForm(driveLetter);
    const toggle = document.getElementById('toggle-unlock-pw');
    const pwInput = document.getElementById('unlock-password');
    toggle?.addEventListener('click', () => {
      const isPw = pwInput.type === 'password';
      pwInput.type = isPw ? 'text' : 'password';
      toggle.textContent = isPw ? 'Hide' : 'Show';
    });
    document.getElementById('unlock-drive-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = document.getElementById('unlock-btn');
      const pw = pwInput.value;
      if (!pw) { this._showError('Enter your storage password.'); return; }
      btn.disabled = true; btn.textContent = 'Unlocking...';
      try {
        const res = await API.invoke('vault:unlock', { password: pw });
        if (res && res.success) {
          APP._applyVaultState(res.state);
          await APP_STATE.initialize();
          APP.render();
        } else {
          this._showError(res?.error || 'Could not unlock storage drive.');
        }
      } catch (err) {
        this._showError(err.message || 'Unlock failed.');
      } finally {
        btn.disabled = false; btn.textContent = 'Unlock Drive';
      }
    });
    document.getElementById('goto-setup-from-unlock')?.addEventListener('click', () => {
      this.showSetupDrive({ fromUnlock: true, driveLetter });
    });
    this._bindAuthThemeToggle();
  },

  async showSetupDrive(opts = {}) {
    const el = document.getElementById('auth-right');
    if (el) el.innerHTML = this._renderSetupDriveForm(opts);
    const sel = document.getElementById('setup-drive-select');
    try {
      const drives = await API.invoke('vault:listDrives') || [];
      if (drives.length > 0) {
        sel.innerHTML = '<option value="">-- Choose Removable Drive --</option>' +
          drives.map(d => `<option value="${this._escapeHtml(d.driveLetter)}">${this._escapeHtml(d.driveLetter)} (${this._escapeHtml(d.label || 'Removable Drive')}${d.hasVault ? ' - Existing data' : ''})</option>`).join('');
      } else {
        sel.innerHTML = '<option value="">No removable drives detected (Insert USB)</option>';
      }
    } catch (_) {
      sel.innerHTML = '<option value="">Insert USB Drive...</option>';
    }

    document.getElementById('goto-import-from-setup')?.addEventListener('click', () => {
      this.showImportLegacy(opts);
    });
    document.getElementById('goto-login-from-setup')?.addEventListener('click', () => {
      if (opts.fromCreateOwner && opts.ownerOpts) {
        this.showCreateOwner(opts.ownerOpts);
      } else if (opts.fromUnlock) {
        this.showUnlockDrive(opts.driveLetter);
      } else if (typeof APP !== 'undefined' && APP._checkFirstTime) {
        APP._checkFirstTime();
      } else {
        this.showLogin({ readOnly: true });
      }
    });
    document.getElementById('goto-readonly-from-setup')?.addEventListener('click', () => {
      const connected = !!(APP && APP._vaultState && !APP._vaultState.isLocked && APP._vaultState.driveLetter);
      this.showLogin({ readOnly: !connected, hasOwner: false });
    });
    document.getElementById('setup-drive-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const driveLetter = sel.value;
      const encryptionPassword = document.getElementById('setup-drive-enc-pw').value || null;
      if (!driveLetter) { this._showError('Select a removable drive.'); return; }
      if (encryptionPassword && encryptionPassword.length < 6) { this._showError('Encryption password must be at least 6 characters.'); return; }

      const btn = document.getElementById('setup-drive-btn');
      btn.disabled = true; btn.textContent = 'Initializing...';
      try {
        const res = await API.invoke('vault:init', { driveLetter, shopName: 'Jwellers Edith', encryptionPassword });
        if (res && res.success) {
          APP._applyVaultState(res.state);
          await APP_STATE.initialize();
          APP.render();
        } else {
          this._showError(res?.error || 'Drive initialization failed.');
        }
      } catch (err) {
        this._showError(err.message || 'Drive initialization failed.');
      } finally {
        btn.disabled = false; btn.textContent = 'Initialize Storage Drive';
      }
    });
    this._bindAuthThemeToggle();
  },

  async showImportLegacy(returnOpts = {}) {
    const el = document.getElementById('auth-right');
    if (el) el.innerHTML = this._renderImportLegacyForm();
    const sel = document.getElementById('auth-legacy-drive');
    const pathInp = document.getElementById('auth-legacy-path');
    try {
      const drives = await API.invoke('vault:listDrives') || [];
      if (drives.length > 0) {
        sel.innerHTML = '<option value="">-- Choose Removable Drive --</option>' +
          drives.map(d => `<option value="${this._escapeHtml(d.driveLetter)}" data-has-vault="${d.hasVault ? '1' : '0'}">${this._escapeHtml(d.driveLetter)} (${this._escapeHtml(d.label || 'Removable Drive')}${d.hasVault ? ' • Has existing data' : ' • Empty'})</option>`).join('');
      } else {
        sel.innerHTML = '<option value="">No removable drives detected (Insert USB)</option>';
      }
    } catch (_) {
      sel.innerHTML = '<option value="">Insert USB Drive...</option>';
    }

    document.getElementById('auth-legacy-browse')?.addEventListener('click', async () => {
      const res = await API.invoke('vault:pickLegacyDb');
      if (res && res.success && res.filePath && pathInp) pathInp.value = res.filePath;
    });

    document.getElementById('auth-legacy-scan')?.addEventListener('click', async () => {
      try {
        const res = await API.invoke('vault:detectLegacy');
        const dbs = res && res.databases ? res.databases.filter(d => d.valid) : [];
        if (dbs.length === 0) {
          this._showError('No old local database found automatically. Use Browse to pick a .db file.');
          return;
        }
        if (pathInp) pathInp.value = dbs[0].path;
        this._showSuccess(`Found ${dbs[0].counts.customers} customers, ${dbs[0].counts.bills} bills, ${dbs[0].counts.girvi_loans} girvi loans (schema v${dbs[0].schemaVersion}).`);
      } catch (err) {
        this._showError(err.message || 'Scan failed');
      }
    });

    document.getElementById('goto-setup-from-import')?.addEventListener('click', () => {
      this.showSetupDrive(returnOpts);
    });

    document.getElementById('auth-import-legacy-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const sourceDbPath = (pathInp?.value || '').trim();
      const targetDrive = sel?.value || '';
      const encryptionPassword = document.getElementById('auth-legacy-pw')?.value || null;
      const allowOverwriteExisting = !!document.getElementById('auth-legacy-overwrite')?.checked;
      const btn = document.getElementById('auth-legacy-submit');

      if (!sourceDbPath) { this._showError('Select an old .db file.'); return; }
      if (!targetDrive) { this._showError('Select a removable USB drive.'); return; }
      if (encryptionPassword && encryptionPassword.length < 6) {
        this._showError('Encryption password must be at least 6 characters.');
        return;
      }

      btn.disabled = true;
      btn.textContent = 'Importing & Verifying...';
      try {
        const res = await API.invoke('vault:importLegacy', {
          sourceDbPath,
          targetDrive,
          encryptionPassword,
          removeOriginal: false,
          allowOverwriteExisting
        });
        if (res && res.success) {
          const r = res.result;
          this._showSuccess(`Imported ${r.recordCounts.customers} customers, ${r.recordCounts.bills} bills, ${r.recordCounts.girvi_loans} girvi! Loading drive...`);
          setTimeout(async () => {
            try {
              const status = await API.invoke('vault:status');
              if (status && typeof APP !== 'undefined') {
                APP._applyVaultState(status);
                await APP_STATE.initialize();
                APP.render();
              }
            } catch (_) {
              this.showLogin({ readOnly: false, hasOwner: true });
            }
          }, 900);
        } else {
          this._showError(res?.error || 'Import failed.');
        }
      } catch (err) {
        this._showError(err.message || 'Import failed.');
      } finally {
        btn.disabled = false;
        btn.textContent = 'Import & Verify';
      }
    });
    this._bindAuthThemeToggle();
  },

  showCreateOwner(opts = {}) {
    this._lastOwnerOpts = opts;
    const el = document.getElementById('auth-right');
    if (el) el.innerHTML = this._renderCreateOwnerForm(opts);
    this._bindCreateOwnerEvents(opts);
    this._bindAuthThemeToggle();
  },

  _bindLoginEvents() {
    const form = document.getElementById('login-form');
    const btn = document.getElementById('login-btn');
    const toggle = document.getElementById('toggle-password');
    const pw = document.getElementById('login-password');

    if (toggle) {
      toggle.addEventListener('click', () => {
        const isPw = pw.type === 'password';
        pw.type = isPw ? 'text' : 'password';
        toggle.textContent = isPw ? 'Hide' : 'Show';
      });
    }

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const username = document.getElementById('login-username').value.trim();
      const password = document.getElementById('login-password').value;

      if (!username || !password) {
        this._showError('Please enter username and password');
        return;
      }

      btn.disabled = true;
      btn.textContent = 'Signing in...';

      try {
        const result = await API.invoke('auth:login', { username, password });
        API.setToken(result.token);
        APP_STATE.set('token', result.token);
        APP_STATE.set('user', result.user);
        await this._redirectAfterLogin();
      } catch (err) {
        this._showError(err.message || 'Login failed');
      } finally {
        btn.disabled = false;
        btn.textContent = 'Sign In';
      }
    });

    document.getElementById('goto-create-owner')?.addEventListener('click', () => {
      this.showCreateOwner(this._lastOwnerOpts || {});
    });
    document.getElementById('goto-setup-drive')?.addEventListener('click', () => {
      this.showSetupDrive();
    });
  },

  _bindCreateOwnerEvents(opts = {}) {
    const form = document.getElementById('create-owner-form');
    const btn = document.getElementById('create-owner-btn');

    [1, 2].forEach(i => {
      const toggle = document.getElementById(`toggle-password${i}`);
      const pw = i === 1 ? document.getElementById('owner-password') : document.getElementById('owner-confirm');
      if (toggle) {
        toggle.addEventListener('click', () => {
          const isPw = pw.type === 'password';
          pw.type = isPw ? 'text' : 'password';
          toggle.textContent = isPw ? 'Hide' : 'Show';
        });
      }
    });

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = document.getElementById('owner-name').value.trim();
      const username = document.getElementById('owner-username').value.trim();
      const phone = document.getElementById('owner-phone').value.trim();
      const password = document.getElementById('owner-password').value;
      const confirm = document.getElementById('owner-confirm').value;

      if (!name || !username || !password) {
        this._showError('Name, username, and password are required');
        return;
      }

      if (password.length < 6) {
        this._showError('Password must be at least 6 characters');
        return;
      }

      if (password !== confirm) {
        this._showError('Passwords do not match');
        return;
      }

      btn.disabled = true;
      btn.textContent = 'Creating account...';
      const yieldUi = () => new Promise(r => setTimeout(r, 30));

      let ownerCreated = false;
      let encryptError = null;
      let redirected = false;
      try {
        await yieldUi();
        await API.invoke('admin:createOwner', { displayName: name, username, password, phone: phone || undefined });
        ownerCreated = true;

        const wantEncrypt = document.getElementById('owner-encrypt-drive')?.checked;
        if (wantEncrypt) {
          btn.textContent = 'Encrypting storage drive...';
          await yieldUi();
          try {
            const encRes = await API.invoke('vault:enableEncryption', { password });
            if (encRes && encRes.state && typeof APP !== 'undefined' && APP._applyVaultState) {
              APP._applyVaultState(encRes.state);
            }
          } catch (encErr) {
            encryptError = encErr.message || 'Could not encrypt storage drive';
            console.warn('Vault encryption notice:', encryptError);
          }
        }

        btn.textContent = 'Signing in...';
        this._showSuccess(encryptError
          ? `Owner account created (encryption skipped: ${encryptError}). Signing in...`
          : 'Owner account created! Signing in...');
        await yieldUi();

        const loginResult = await API.invoke('auth:login', { username, password });
        API.setToken(loginResult.token);
        APP_STATE.set('token', loginResult.token);
        APP_STATE.set('user', loginResult.user);
        redirected = true;
        await this._redirectAfterLogin();
      } catch (err) {
        if (ownerCreated && !redirected) {
          this._showError(`Owner account was created, but auto sign-in failed: ${err.message || 'Please sign in manually.'}`);
          btn.disabled = false;
          btn.textContent = 'Sign In';
          setTimeout(() => this.showLogin({ readOnly: false, hasOwner: true }), 1500);
          return;
        }
        this._showError(err.message || 'Failed to create owner');
      } finally {
        if (!redirected && !ownerCreated) {
          btn.disabled = false;
          btn.textContent = 'Create Owner Account';
        }
      }
    });

    document.getElementById('goto-change-drive-from-owner')?.addEventListener('click', () => {
      this.showSetupDrive({ fromCreateOwner: true, ownerOpts: opts });
    });

    document.getElementById('goto-login')?.addEventListener('click', () => {
      const connected = !!(APP && APP._vaultState && !APP._vaultState.isLocked && APP._vaultState.driveLetter);
      this.showLogin({ readOnly: !connected, hasOwner: false });
    });
  },

  async _redirectAfterLogin() {
    await APP_STATE.loadPermissions();
    try {
      const { setupComplete } = await API.invoke('settings:checkSetup');
      if (!setupComplete) {
        APP_STATE.set('screen', 'setup');
      } else {
        APP_STATE.set('screen', 'app');
      }
    } catch (e) {
      APP_STATE.set('screen', 'app');
    }
    APP.render();
  },

  _showError(msg) {
    const el = document.getElementById('auth-alert');
    if (el) el.innerHTML = `<div class="alert alert-error">${this._escapeHtml(msg)}</div>`;
  },

  _showSuccess(msg) {
    const el = document.getElementById('auth-alert');
    if (el) el.innerHTML = `<div class="alert alert-success">${this._escapeHtml(msg)}</div>`;
  },

  _bindAuthThemeToggle() {
    const btn = document.getElementById('auth-theme-toggle');
    const updateIcon = () => {
      const theme = document.documentElement.getAttribute('data-theme') || 'dark';
      const icon = document.getElementById('auth-theme-icon');
      const label = document.getElementById('auth-theme-label');
      if (icon && label) {
        icon.textContent = theme === 'dark' ? '🌙' : '☀️';
        label.textContent = theme === 'dark' ? 'Dark' : 'Light';
      }
    };
    updateIcon();

    if (btn && !btn._bound) {
      btn._bound = true;
      btn.addEventListener('click', () => {
        const cur = document.documentElement.getAttribute('data-theme') || 'dark';
        const next = cur === 'dark' ? 'light' : 'dark';
        document.documentElement.setAttribute('data-theme', next);
        localStorage.setItem('app_theme', next);
        updateIcon();
        if (typeof Toast !== 'undefined') {
          Toast.show(`Theme: ${next === 'dark' ? '🌙 Dark Mode' : '☀️ Light Mode'}`, 'info');
        }
      });
    }
  },

  _escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
  }
};

window.AUTH_SCREEN = AUTH_SCREEN;