const { ipcMain, shell } = require('electron');
const updaterService = require('../../services/updater.service');

function registerUpdaterIpc() {
  ipcMain.handle('updater:getVersion', async () => {
    return updaterService.getCurrentVersion();
  });

  ipcMain.handle('updater:check', async () => {
    return updaterService.checkForUpdates();
  });

  ipcMain.handle('updater:downloadAndInstall', async (event, releaseInfo = {}) => {
    try {
      const dl = await updaterService.downloadAndVerifyUpdate(releaseInfo, (prog) => {
        try {
          if (event && event.sender && !event.sender.isDestroyed()) {
            event.sender.send('updater:progress', prog);
          }
        } catch (_) {}
      });
      const openErr = await shell.openPath(dl.filePath);
      if (openErr) {
        return { success: false, error: openErr, filePath: dl.filePath };
      }
      return { success: true, filePath: dl.filePath, sha512Verified: dl.sha512Verified };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('updater:openRelease', async (event, payload) => {
    const rawUrl = typeof payload === 'string' ? payload : (payload && typeof payload.url === 'string' ? payload.url : '');
    if (
      rawUrl &&
      (
        rawUrl.startsWith('https://github.com/AdvetGupta/') ||
        rawUrl.startsWith('https://objects.githubusercontent.com/') ||
        rawUrl.startsWith('https://release-assets.githubusercontent.com/')
      )
    ) {
      await shell.openExternal(rawUrl);
      return { success: true };
    }
    return { success: false, error: 'Invalid release URL' };
  });
}

module.exports = { registerUpdaterIpc };
