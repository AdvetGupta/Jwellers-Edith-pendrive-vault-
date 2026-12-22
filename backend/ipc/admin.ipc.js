const { getDb, isDecoy } = require('../../database/connection');
const { AppError } = require('../../errors/app-error');
const usbVaultService = require('../../services/usb_vault.service');

const handlers = [
  {
    channel: 'admin:checkOwner',
    handler: async () => {
      const vaultState = usbVaultService.getVaultState();
      const decoy = isDecoy();
      if (decoy) {
        return {
          hasOwner: false,
          ownerCount: 0,
          isDecoy: true,
          vaultMounted: false,
          needsPassword: !!vaultState.needsPassword,
          isEncrypted: !!vaultState.isEncrypted,
          driveLetter: vaultState.driveLetter || null
        };
      }
      const db = getDb();
      const ownerRole = db.prepare("SELECT id FROM roles WHERE name = 'owner'").get();
      if (!ownerRole) {
        return {
          hasOwner: false,
          ownerCount: 0,
          isDecoy: false,
          vaultMounted: true,
          needsPassword: false,
          isEncrypted: !!vaultState.isEncrypted,
          driveLetter: vaultState.driveLetter || null
        };
      }
      const ownerRow = db.prepare('SELECT COUNT(*) as count FROM users WHERE role_id = ? AND is_active = 1').get(ownerRole.id);
      const count = ownerRow ? Number(ownerRow.count) : 0;
      return {
        hasOwner: count > 0,
        ownerCount: count,
        isDecoy: false,
        vaultMounted: true,
        needsPassword: false,
        isEncrypted: !!vaultState.isEncrypted,
        driveLetter: vaultState.driveLetter || null
      };
    }
  },
  {
    channel: 'admin:createOwner',
    handler: async (event, { displayName, username, password, phone, referenceCode } = {}) => {
      if (isDecoy()) {
        throw AppError.authorization('Read-only / Storage not connected. Connect and initialize a storage drive first.');
      }
      const { authService } = require('../../services');
      return authService.createFirstOwner({ displayName, username, password, phone, referenceCode });
    }
  }
];

module.exports = handlers;
