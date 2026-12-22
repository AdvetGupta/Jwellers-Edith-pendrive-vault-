const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { app } = require('electron');
const logger = require('../logging/logger');

const GITHUB_REPO = 'AdvetGupta/Jwellers-Edith-pendrive-vault-';
const ALLOWED_HOSTS = new Set(['github.com', 'api.github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com']);

function parseLatestYmlSha512(ymlText) {
  const match = String(ymlText || '').match(/^\s*sha512:\s*([A-Za-z0-9+/=]+)\s*$/m);
  return match ? match[1].trim() : null;
}

class UpdaterService {
  getCurrentVersion() {
    try {
      return (app && typeof app.getVersion === 'function') ? app.getVersion() : require('../package.json').version;
    } catch (_) {
      return '2.0.0';
    }
  }

  async checkForUpdates() {
    const currentVersion = this.getCurrentVersion();
    logger.info(`[Updater] Checking for updates against ${GITHUB_REPO}... (Current: v${currentVersion})`);

    return new Promise((resolve) => {
      const options = {
        hostname: 'api.github.com',
        path: `/repos/${GITHUB_REPO}/releases/latest`,
        method: 'GET',
        headers: {
          'User-Agent': 'Jwellers-Edith-App',
          'Accept': 'application/vnd.github.v3+json'
        }
      };

      const req = https.request(options, (res) => {
        let body = '';
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => {
          if (res.statusCode === 200) {
            try {
              const release = JSON.parse(body);
              const latestTag = (release.tag_name || '').replace(/^v/, '');
              const hasUpdate = this._isNewerVersion(latestTag, currentVersion);
              const assets = release.assets || [];

              const exeAsset = assets.find(a => a.name && a.name.endsWith('.exe'));
              const ymlAsset = assets.find(a => a.name === 'latest.yml');

              resolve({
                hasUpdate,
                currentVersion,
                latestVersion: latestTag || currentVersion,
                releaseName: release.name || release.tag_name,
                releaseNotes: release.body || 'Performance improvements and bug fixes.',
                downloadUrl: exeAsset ? exeAsset.browser_download_url : release.html_url,
                assetName: exeAsset ? exeAsset.name : null,
                assetSize: exeAsset ? exeAsset.size : null,
                latestYmlUrl: ymlAsset ? ymlAsset.browser_download_url : null,
                publishedAt: release.published_at
              });
            } catch (e) {
              resolve({ hasUpdate: false, currentVersion, error: e.message });
            }
          } else {
            resolve({ hasUpdate: false, currentVersion, status: res.statusCode });
          }
        });
      });

      req.on('error', (err) => {
        logger.warn(`[Updater] Offline or update check failed: ${err.message}`);
        resolve({ hasUpdate: false, currentVersion, offline: true });
      });

      req.setTimeout(5000, () => {
        req.destroy();
        resolve({ hasUpdate: false, currentVersion, timeout: true });
      });

      req.end();
    });
  }

  _fetchBuffer(url, maxRedirects = 5) {
    return new Promise((resolve, reject) => {
      let parsed;
      try { parsed = new URL(url); } catch (_) { return reject(new Error('Invalid URL')); }
      if (parsed.protocol !== 'https:' || !ALLOWED_HOSTS.has(parsed.hostname)) {
        return reject(new Error(`Blocked untrusted update host: ${parsed.hostname}`));
      }

      const req = https.get(url, { headers: { 'User-Agent': 'Jwellers-Edith-App' } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && maxRedirects > 0) {
          res.resume();
          return resolve(this._fetchBuffer(res.headers.location, maxRedirects - 1));
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`Download failed with HTTP ${res.statusCode}`));
        }
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks)));
      });
      req.on('error', reject);
      req.setTimeout(15000, () => { req.destroy(); reject(new Error('Request timed out')); });
    });
  }

  _downloadToFile(url, destPath, onProgress = null, maxRedirects = 5) {
    return new Promise((resolve, reject) => {
      let parsed;
      try { parsed = new URL(url); } catch (_) { return reject(new Error('Invalid URL')); }
      if (parsed.protocol !== 'https:' || !ALLOWED_HOSTS.has(parsed.hostname)) {
        return reject(new Error(`Blocked untrusted update host: ${parsed.hostname}`));
      }

      const req = https.get(url, { headers: { 'User-Agent': 'Jwellers-Edith-App' } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && maxRedirects > 0) {
          res.resume();
          return resolve(this._downloadToFile(res.headers.location, destPath, onProgress, maxRedirects - 1));
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`Installer download failed with HTTP ${res.statusCode}`));
        }

        const total = parseInt(res.headers['content-length'] || '0', 10) || 0;
        let downloaded = 0;
        const hash = crypto.createHash('sha512');
        const out = fs.createWriteStream(destPath);

        res.on('data', (chunk) => {
          downloaded += chunk.length;
          hash.update(chunk);
          if (typeof onProgress === 'function') {
            onProgress({ downloaded, total, percent: total ? Math.round((downloaded / total) * 100) : null });
          }
        });

        res.pipe(out);
        out.on('finish', () => {
          out.close(() => {
            resolve({ filePath: destPath, size: downloaded, sha512Base64: hash.digest('base64') });
          });
        });
        out.on('error', (err) => {
          try { if (fs.existsSync(destPath)) fs.unlinkSync(destPath); } catch (_) {}
          reject(err);
        });
      });

      req.on('error', (err) => {
        try { if (fs.existsSync(destPath)) fs.unlinkSync(destPath); } catch (_) {}
        reject(err);
      });
      req.setTimeout(120000, () => { req.destroy(); reject(new Error('Download timed out')); });
    });
  }

  /**
   * Downloads the GitHub Release .exe to a temp folder, verifies size + SHA-512 against latest.yml,
   * and returns the verified installer path ready to launch.
   */
  async downloadAndVerifyUpdate({ downloadUrl, assetName, assetSize, latestYmlUrl }, onProgress = null) {
    if (!downloadUrl) throw new Error('No installer download URL provided.');

    let expectedSha512 = null;
    if (latestYmlUrl) {
      try {
        const ymlBuf = await this._fetchBuffer(latestYmlUrl);
        expectedSha512 = parseLatestYmlSha512(ymlBuf.toString('utf8'));
      } catch (err) {
        logger.warn(`[Updater] Could not fetch latest.yml checksum: ${err.message}`);
      }
    }

    const safeName = (assetName || 'Jwellers-Edith-Update.exe').replace(/[^A-Za-z0-9._\- ]/g, '_');
    const destPath = path.join(os.tmpdir(), safeName);
    const dl = await this._downloadToFile(downloadUrl, destPath, onProgress);

    if (assetSize && dl.size !== assetSize) {
      try { fs.unlinkSync(destPath); } catch (_) {}
      throw new Error(`Installer size mismatch (got ${dl.size}, expected ${assetSize}).`);
    }

    if (expectedSha512 && dl.sha512Base64 !== expectedSha512) {
      try { fs.unlinkSync(destPath); } catch (_) {}
      throw new Error('Installer SHA-512 verification failed! Download rejected for safety.');
    }

    logger.info(`[Updater] Verified update installer saved to ${destPath} (sha512Verified: ${!!expectedSha512})`);
    return { ...dl, sha512Verified: !!expectedSha512 };
  }

  _isNewerVersion(latest, current) {
    if (!latest || !current) return false;
    const lParts = latest.split('.').map(n => parseInt(n, 10) || 0);
    const cParts = current.split('.').map(n => parseInt(n, 10) || 0);
    for (let i = 0; i < Math.max(lParts.length, cParts.length); i++) {
      const l = lParts[i] || 0;
      const c = cParts[i] || 0;
      if (l > c) return true;
      if (l < c) return false;
    }
    return false;
  }
}

module.exports = new UpdaterService();
