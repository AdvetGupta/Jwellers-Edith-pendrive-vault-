const { ipcMain, shell } = require('electron');
const updaterService = require('../../services/updater.service');

function registerUpdaterIpc() {
  ipcMain.handle('updater:getVersion', async () => {
    return updaterService.getCurrentVersion();
  });

  ipcMain.handle('updater:check', async () => {
    return updaterService.checkForUpdates();
  });

  ipcMain.handle('updater:openRelease', async (event, url) => {
    if (
      typeof url === 'string' &&
      (url.startsWith('https://github.com/AdvetGupta/') || url.startsWith('https://objects.githubusercontent.com/'))
    ) {
      await shell.openExternal(url);
      return { success: true };
    }
    return { success: false, error: 'Invalid release URL' };
  });
}

module.exports = { registerUpdaterIpc };
